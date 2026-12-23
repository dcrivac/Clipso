// Clipso license server — Cloudflare Workers + D1.
//
// A port of backend/server.js (Express + PostgreSQL). The macOS app's
// requests and the JSON it reads back are unchanged:
//   POST /api/licenses/activate    { license_key, device_id, device_name?, device_model?, os_version?, app_version? }
//   POST /api/licenses/validate    { license_key, device_id }
//   POST /api/licenses/deactivate  { license_key, device_id }
//   GET  /api/licenses/:key        admin (Bearer ADMIN_TOKEN)
//   POST /api/admin/licenses       admin: issue a license by hand
//   POST /api/admin/licenses/:key/email  admin: (re)send the license email
//   POST /webhook/paddle           Paddle Billing notifications
//   GET  /health, /health/ready
//   scheduled (cron)               retry license emails that failed to send
//
// Bindings (wrangler.toml): DB (D1), LICENSE_LIMITER (rate limit, optional).
// Secrets: PADDLE_WEBHOOK_SECRET, PADDLE_API_KEY (customer.read, for buyer emails),
//          ADMIN_TOKEN, RESEND_API_KEY (optional).
// Vars: PADDLE_ENVIRONMENT, PADDLE_WEBHOOK_IP_ALLOWLIST, SUBSCRIPTION_GRACE_DAYS,
//       LICENSE_EMAIL_FROM (optional, needed with RESEND_API_KEY).

import { verifyPaddleSignature, createAllowlist, allowlistEnabled, bytesToHex, timingSafeEqual, fetchCustomerEmail } from './paddle.js';

const paddleIps = createAllowlist();

// ============================================================================
// HTTP helpers
// ============================================================================

const BASE_HEADERS = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
};

function json(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: BASE_HEADERS });
}

function clientIp(request) {
    return request.headers.get('CF-Connecting-IP') || '';
}

async function readJson(request) {
    const text = await request.text();
    if (!text) return {};
    const ct = request.headers.get('Content-Type') || '';
    if (ct.includes('application/x-www-form-urlencoded')) {
        return Object.fromEntries(new URLSearchParams(text));
    }
    return JSON.parse(text);
}

const nowIso = () => new Date().toISOString();

// ============================================================================
// License helpers
// ============================================================================

/** CLIPSO-XXXX-XXXX-XXXX-XXXX from SHA-256 of the transaction id (same as backend/). */
export async function generateLicenseKey(seed) {
    const hash = bytesToHex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed)));
    return `CLIPSO-${hash.substring(0, 16).match(/.{1,4}/g).join('-').toUpperCase()}`;
}

/**
 * Expiry for a subscription license: end of the billing period this
 * transaction pays for plus a grace window, or one interval from now if the
 * payload has no billing_period.
 */
export function subscriptionExpiry(data, billingCycle, graceDays = 3, now = Date.now()) {
    const grace = graceDays * 24 * 60 * 60 * 1000;
    const endsAt = data?.billing_period?.ends_at ? new Date(data.billing_period.ends_at) : null;
    if (endsAt && !Number.isNaN(endsAt.getTime())) return new Date(endsAt.getTime() + grace);
    const days = { day: 1, week: 7, month: 31, year: 366 }[billingCycle?.interval] || 366;
    const frequency = billingCycle?.frequency || 1;
    return new Date(now + days * frequency * 24 * 60 * 60 * 1000 + grace);
}

export function checkLicenseStatus(license, now = new Date()) {
    if (license.status !== 'active') return { valid: false, reason: 'license_inactive' };
    if (license.expires_at && now > new Date(license.expires_at)) return { valid: false, reason: 'license_expired' };
    return { valid: true };
}

function statusError(reason) {
    return { error: reason.toUpperCase(), message: `License is ${reason.replace('_', ' ')}` };
}

function logValidation(env, ctx, licenseKey, deviceId, result, ip, userAgent) {
    const p = env.DB.prepare(
        'INSERT INTO validation_logs (license_key, device_id, validation_result, ip_address, user_agent) VALUES (?, ?, ?, ?, ?)',
    ).bind(licenseKey, deviceId ?? null, result, ip || null, userAgent || null).run()
        .catch(err => console.error('❌ Failed to log validation:', err.message));
    if (ctx?.waitUntil) ctx.waitUntil(p); else return p;
}

async function getLicense(env, licenseKey) {
    return env.DB.prepare('SELECT * FROM licenses WHERE license_key = ?').bind(licenseKey).first();
}

async function rateLimited(env, request, route) {
    if (!env.LICENSE_LIMITER) return false;
    const { success } = await env.LICENSE_LIMITER.limit({ key: `${route}:${clientIp(request)}` });
    return !success;
}

function requireParams(body) {
    if (!body.license_key || !body.device_id) {
        return json({ success: false, error: 'MISSING_PARAMETERS', message: 'license_key and device_id are required' }, 400);
    }
    return null;
}

// ============================================================================
// License endpoints
// ============================================================================

async function activate(request, env, ctx) {
    const body = await readJson(request);
    const missing = requireParams(body);
    if (missing) return missing;

    const { license_key, device_id, device_name, device_model, os_version, app_version } = body;
    const ip = clientIp(request);
    const ua = request.headers.get('User-Agent');

    const license = await getLicense(env, license_key);
    if (!license) {
        logValidation(env, ctx, license_key, device_id, 'invalid_key', ip, ua);
        return json({ success: false, error: 'INVALID_LICENSE', message: 'License key not found' }, 404);
    }

    const status = checkLicenseStatus(license);
    if (!status.valid) {
        logValidation(env, ctx, license_key, device_id, status.reason, ip, ua);
        return json({ success: false, ...statusError(status.reason) }, 403);
    }

    const now = nowIso();
    const device = await env.DB.prepare('SELECT * FROM devices WHERE license_id = ? AND device_id = ?')
        .bind(license.id, device_id).first();

    if (device?.is_active) {
        await env.DB.batch([
            env.DB.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').bind(now, device.id),
            env.DB.prepare('UPDATE licenses SET last_validated = ? WHERE id = ?').bind(now, license.id),
        ]);
        return json({
            success: true,
            message: 'Device already activated',
            license_type: license.license_type,
            expires_at: license.expires_at,
            device_id: device.device_id,
        });
    }

    // New or previously deactivated device: only if under the device limit.
    // The count and the write are one statement, so two activations racing
    // each other can't both slip under the limit.
    const underLimit = '(SELECT COUNT(*) FROM devices WHERE license_id = ? AND is_active = 1) < ?';
    let result;
    if (device) {
        result = await env.DB.prepare(
            `UPDATE devices SET is_active = 1, last_seen = ?, deactivated_at = NULL WHERE id = ? AND ${underLimit}`,
        ).bind(now, device.id, license.id, license.device_limit).run();
    } else {
        result = await env.DB.prepare(
            `INSERT INTO devices (license_id, device_id, device_name, device_model, os_version, app_version, ip_address, activated_at, last_seen)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${underLimit}`,
        ).bind(
            license.id, device_id, device_name ?? null, device_model ?? null, os_version ?? null, app_version ?? null,
            ip || null, now, now, license.id, license.device_limit,
        ).run();
    }

    const used = (await env.DB.prepare('SELECT COUNT(*) AS n FROM devices WHERE license_id = ? AND is_active = 1')
        .bind(license.id).first()).n;

    if (!result.meta?.changes) {
        logValidation(env, ctx, license_key, device_id, 'device_limit_exceeded', ip, ua);
        return json({
            success: false,
            error: 'DEVICE_LIMIT_EXCEEDED',
            message: `Maximum ${license.device_limit} devices allowed. Deactivate a device to continue.`,
            devices_used: used,
            devices_limit: license.device_limit,
        }, 403);
    }

    await env.DB.prepare('UPDATE licenses SET last_validated = ? WHERE id = ?').bind(now, license.id).run();
    logValidation(env, ctx, license_key, device_id, 'success', ip, ua);

    if (device) {
        return json({
            success: true,
            message: 'Device reactivated',
            license_type: license.license_type,
            expires_at: license.expires_at,
            device_id: device.device_id,
        });
    }
    return json({
        success: true,
        message: 'Device activated successfully',
        license_type: license.license_type,
        expires_at: license.expires_at,
        devices_used: used,
        devices_limit: license.device_limit,
    });
}

async function validate(request, env, ctx) {
    const body = await readJson(request);
    const missing = requireParams(body);
    if (missing) return missing;

    const { license_key, device_id } = body;
    const ip = clientIp(request);
    const ua = request.headers.get('User-Agent');

    const license = await getLicense(env, license_key);
    if (!license) {
        logValidation(env, ctx, license_key, device_id, 'invalid_key', ip, ua);
        return json({ success: false, error: 'INVALID_LICENSE', message: 'License key not found', valid: false }, 404);
    }

    const status = checkLicenseStatus(license);
    if (!status.valid) {
        logValidation(env, ctx, license_key, device_id, status.reason, ip, ua);
        return json({ success: false, ...statusError(status.reason), valid: false });
    }

    const device = await env.DB.prepare('SELECT id FROM devices WHERE license_id = ? AND device_id = ? AND is_active = 1')
        .bind(license.id, device_id).first();
    if (!device) {
        logValidation(env, ctx, license_key, device_id, 'device_not_activated', ip, ua);
        return json({
            success: false,
            error: 'DEVICE_NOT_ACTIVATED',
            message: 'This device is not activated for this license',
            valid: false,
        });
    }

    const now = nowIso();
    await env.DB.batch([
        env.DB.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').bind(now, device.id),
        env.DB.prepare('UPDATE licenses SET last_validated = ? WHERE id = ?').bind(now, license.id),
    ]);
    logValidation(env, ctx, license_key, device_id, 'success', ip, ua);

    return json({
        success: true,
        valid: true,
        license_type: license.license_type,
        expires_at: license.expires_at,
        email: license.email,
    });
}

async function deactivate(request, env) {
    const body = await readJson(request);
    const missing = requireParams(body);
    if (missing) return missing;

    const license = await getLicense(env, body.license_key);
    if (!license) return json({ success: false, error: 'INVALID_LICENSE', message: 'License key not found' }, 404);

    const result = await env.DB.prepare(
        'UPDATE devices SET is_active = 0, deactivated_at = ? WHERE license_id = ? AND device_id = ? AND is_active = 1',
    ).bind(nowIso(), license.id, body.device_id).run();

    if (!result.meta?.changes) {
        return json({ success: false, error: 'DEVICE_NOT_FOUND', message: 'Device not found or already deactivated' }, 404);
    }
    return json({ success: true, message: 'Device deactivated successfully' });
}

// ============================================================================
// Admin endpoints
// ============================================================================

function isAdmin(request, env) {
    const expected = env.ADMIN_TOKEN;
    if (!expected) return null; // disabled rather than open
    const provided = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const enc = new TextEncoder();
    return timingSafeEqual(enc.encode(provided), enc.encode(expected));
}

function adminGate(request, env) {
    const ok = isAdmin(request, env);
    if (ok === null) return json({ success: false, error: 'NOT_FOUND' }, 404);
    if (!ok) return json({ success: false, error: 'UNAUTHORIZED' }, 401);
    return null;
}

async function licenseInfo(request, env, licenseKey) {
    const denied = adminGate(request, env);
    if (denied) return denied;

    const license = await getLicense(env, licenseKey);
    if (!license) return json({ success: false, error: 'INVALID_LICENSE', message: 'License key not found' }, 404);

    const { results: devices } = await env.DB.prepare(
        `SELECT device_id, device_name, device_model, activated_at, last_seen, is_active
         FROM devices WHERE license_id = ? AND is_active = 1 ORDER BY activated_at`,
    ).bind(license.id).all();

    return json({
        success: true,
        license: {
            license_key: license.license_key,
            email: license.email,
            license_type: license.license_type,
            status: license.status,
            valid: checkLicenseStatus(license).valid,
            purchased_at: license.purchased_at,
            expires_at: license.expires_at,
            device_limit: license.device_limit,
            devices: devices.map(d => ({ ...d, is_active: Boolean(d.is_active) })),
            devices_used: devices.length,
        },
    });
}

/** Issue a license by hand (replaces backend/generate-license.js). */
async function createManualLicense(request, env) {
    const denied = adminGate(request, env);
    if (denied) return denied;

    const body = await readJson(request);
    const email = String(body.email || '').trim();
    const licenseType = body.license_type || 'lifetime';
    const deviceLimit = Number.isInteger(body.device_limit) ? body.device_limit : 3;
    if (!email || !email.includes('@')) {
        return json({ success: false, error: 'MISSING_PARAMETERS', message: 'A valid email is required' }, 400);
    }
    if (!['lifetime', 'annual', 'monthly'].includes(licenseType)) {
        return json({ success: false, error: 'INVALID_LICENSE_TYPE', message: 'license_type must be lifetime, annual or monthly' }, 400);
    }
    const expiresAt = body.expires_at ? new Date(body.expires_at) : null;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
        return json({ success: false, error: 'INVALID_EXPIRES_AT', message: 'expires_at must be an ISO date' }, 400);
    }

    const random = bytesToHex(crypto.getRandomValues(new Uint8Array(8)));
    const transactionId = `manual_${Date.now()}_${random}`;
    const licenseKey = await generateLicenseKey(transactionId);
    const now = nowIso();

    await env.DB.prepare(
        `INSERT INTO licenses (license_key, email, transaction_id, product_id, price_id, license_type, status, device_limit, purchased_at, expires_at, custom_data)
         VALUES (?, ?, ?, 'manual', 'manual', ?, 'active', ?, ?, ?, ?)`,
    ).bind(licenseKey, email, transactionId, licenseType, deviceLimit, now, expiresAt?.toISOString() ?? null,
        JSON.stringify({ source: 'admin', note: body.note ?? null })).run();

    return json({ success: true, license_key: licenseKey, email, license_type: licenseType, expires_at: expiresAt?.toISOString() ?? null }, 201);
}

// ============================================================================
// Paddle webhook
// ============================================================================

async function paddleWebhook(request, env, ctx) {
    if (allowlistEnabled(env.PADDLE_WEBHOOK_IP_ALLOWLIST)) {
        const verdict = await paddleIps.check(clientIp(request), env.PADDLE_ENVIRONMENT);
        if (verdict === 'unavailable') {
            console.error('❌ Paddle IP allowlist unavailable — 503 so Paddle retries');
            return json({ error: 'Webhook IP allowlist unavailable' }, 503);
        }
        if (verdict === 'blocked') {
            console.error(`❌ Rejected webhook from non-Paddle IP ${clientIp(request)}`);
            return json({ error: 'Forbidden' }, 403);
        }
    }

    // The signature covers the exact bytes Paddle sent: read text, verify, then parse.
    const rawBody = await request.text();
    if (!env.PADDLE_WEBHOOK_SECRET) console.error('❌ PADDLE_WEBHOOK_SECRET is not set — rejecting webhook');
    if (!(await verifyPaddleSignature(rawBody, request.headers.get('Paddle-Signature'), env.PADDLE_WEBHOOK_SECRET))) {
        return json({ error: 'Invalid signature' }, 401);
    }

    let event;
    try {
        event = JSON.parse(rawBody);
    } catch {
        return json({ error: 'Invalid payload' }, 400);
    }

    const eventId = event.event_id;
    const eventType = event.event_type;
    if (!eventId || !eventType) return json({ error: 'Invalid payload' }, 400);
    console.log(`🔄 Received Paddle webhook: ${eventType} (${eventId})`);

    const inserted = await env.DB.prepare(
        `INSERT OR IGNORE INTO webhook_events (event_id, event_type, transaction_id, customer_id, subscription_id, payload)
         VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(eventId, eventType, event.data?.transaction_id ?? event.data?.id ?? null, event.data?.customer_id ?? null,
        event.data?.subscription_id ?? null, rawBody).run();

    if (!inserted.meta?.changes) {
        const prior = await env.DB.prepare('SELECT processed FROM webhook_events WHERE event_id = ?').bind(eventId).first();
        if (prior?.processed) return json({ received: true, message: 'Event already processed' });
        // An earlier delivery failed part-way: process it again.
    }

    try {
        const { statements, afterCommit } = await planEvent(env, event);
        statements.push(env.DB.prepare(
            'UPDATE webhook_events SET processed = 1, processed_at = ?, error = NULL WHERE event_id = ?',
        ).bind(nowIso(), eventId));
        await env.DB.batch(statements); // all-or-nothing
        if (afterCommit) ctx?.waitUntil ? ctx.waitUntil(afterCommit()) : await afterCommit();
        return json({ received: true });
    } catch (err) {
        console.error('❌ Webhook processing error:', err);
        await env.DB.prepare('UPDATE webhook_events SET error = ? WHERE event_id = ?')
            .bind(String(err.message || err), eventId).run().catch(() => {});
        return json({ error: 'Webhook processing failed' }, 500);
    }
}

/** Work out the writes for one event. Returns D1 statements to run as one batch. */
async function planEvent(env, event) {
    const data = event.data || {};
    const now = nowIso();
    const setStatus = (status, subscriptionId) => env.DB.prepare(
        'UPDATE licenses SET status = ?, updated_at = ? WHERE paddle_subscription_id = ?',
    ).bind(status, now, subscriptionId);

    switch (event.event_type) {
        case 'transaction.completed':
            return planTransactionCompleted(env, data);

        case 'transaction.updated':
            // Delivery order isn't guaranteed; only a completed status changes anything.
            // Paddle also sends this when a refund is applied to the transaction,
            // still with status completed, so it must not undo a refund.
            if (data.status !== 'completed') return { statements: [] };
            return {
                statements: [env.DB.prepare(
                    `UPDATE licenses SET status = 'active', updated_at = ?
                     WHERE transaction_id = ? AND status NOT IN ('refunded', 'chargeback')`,
                ).bind(now, data.id)],
            };

        case 'subscription.activated':
            return { statements: [setStatus('active', data.id)] };

        // Paddle Billing spells it "canceled"; keep the old spelling too.
        case 'subscription.canceled':
        case 'subscription.cancelled':
            return { statements: [setStatus('cancelled', data.id)] };

        case 'subscription.past_due':
            return { statements: [setStatus('past_due', data.id)] };

        case 'adjustment.created':
        case 'adjustment.updated':
            return planAdjustment(env, data);

        default:
            console.log(`⚠️ Unhandled event type: ${event.event_type}`);
            return { statements: [] };
    }
}

async function planTransactionCompleted(env, data) {
    const items = data.items || [];
    if (items.length === 0) {
        console.error('❌ No items in transaction');
        return { statements: [] };
    }

    const price = items[0].price || {};
    const billingCycle = price.billing_cycle;
    const now = nowIso();

    let licenseType = 'lifetime';
    let expiresAt = null;
    if (billingCycle) {
        if (billingCycle.interval === 'year') licenseType = 'annual';
        else if (billingCycle.interval === 'month') licenseType = 'monthly';
        expiresAt = subscriptionExpiry(data, billingCycle, Number(env.SUBSCRIPTION_GRACE_DAYS ?? 3)).toISOString();
    }

    // Renewal: Paddle makes a new transaction each billing period. Extend the
    // existing license instead of minting a second key.
    if (data.subscription_id) {
        const existing = await env.DB.prepare(
            `SELECT id, license_key FROM licenses
             WHERE paddle_subscription_id = ? AND transaction_id <> ?
             ORDER BY created_at ASC LIMIT 1`,
        ).bind(data.subscription_id, data.id).first();
        if (existing) {
            console.log(`✅ License ${existing.license_key} renewed until ${expiresAt} (transaction ${data.id})`);
            return {
                statements: [env.DB.prepare(
                    `UPDATE licenses
                     SET status = 'active',
                         expires_at = CASE WHEN expires_at IS NULL OR expires_at < ?1 THEN ?1 ELSE expires_at END,
                         updated_at = ?2
                     WHERE id = ?3`,
                ).bind(expiresAt, now, existing.id)],
            };
        }
    }

    const email = data.customer?.email || await customerEmail(env, data.customer_id);
    const licenseKey = await generateLicenseKey(data.id);
    console.log(`✅ License created: ${licenseKey} (type: ${licenseType})`);

    return {
        statements: [env.DB.prepare(
            `INSERT INTO licenses
             (license_key, email, transaction_id, product_id, price_id, license_type, status, purchased_at, expires_at,
              paddle_customer_id, paddle_subscription_id, custom_data, email_status)
             VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, 'pending')
             ON CONFLICT (transaction_id) DO UPDATE SET updated_at = excluded.updated_at,
                 status = CASE WHEN licenses.status IN ('refunded', 'chargeback') THEN licenses.status ELSE 'active' END,
                 email = CASE WHEN licenses.email = '' THEN excluded.email ELSE licenses.email END`,
        ).bind(licenseKey, email ?? '', data.id, price.product_id ?? '', price.id ?? '', licenseType,
            data.created_at || now, expiresAt, data.customer_id ?? null, data.subscription_id ?? null,
            JSON.stringify(data.custom_data || {}))],
        // Sends now; if that fails (or there is no email yet), the scheduled job retries.
        afterCommit: () => deliverLicenseEmail(env, licenseKey),
    };
}

// Paddle adjustments: refunds, credits and chargebacks against a transaction.
// Docs: https://developer.paddle.com/webhooks/adjustments/adjustment-updated
const REVOKING_ADJUSTMENTS = { refund: 'refunded', chargeback: 'chargeback' };

/**
 * Full when the adjustment says so, or when every line item is refunded in
 * full: refunding items can arrive with a top-level type of partial. Clipso
 * sells one item per transaction, so that is the whole purchase.
 */
export function isFullRefund(data) {
    if (data.type === 'full') return true;
    const items = data.items || [];
    return items.length > 0 && items.every(item => item.type === 'full');
}

/**
 * A full refund or a chargeback revokes the license the transaction paid
 * for; a reversed chargeback restores it. Partial refunds and credits leave
 * the license alone. Refunds can arrive as pending_approval first: nothing
 * changes until Paddle approves them (adjustment.updated).
 */
async function planAdjustment(env, data) {
    const label = `${data.action} ${data.id} (${data.status}, ${data.type ?? 'partial'}) on ${data.transaction_id}`;
    if (data.status !== 'approved') {
        console.log(`⚠️ Adjustment not approved yet, no change: ${label}`);
        return { statements: [] };
    }

    const restoring = data.action === 'chargeback_reverse';
    const newStatus = restoring ? 'active' : REVOKING_ADJUSTMENTS[data.action];
    if (!newStatus) {
        console.log(`⚠️ Adjustment does not affect licenses: ${label}`);
        return { statements: [] };
    }
    if (data.action === 'refund' && !isFullRefund(data)) {
        console.log(`⚠️ Partial refund, license stays active: ${label}`);
        return { statements: [] };
    }

    // A one-time purchase's license carries its transaction id. A subscription
    // license carries the first transaction's id, so a refunded renewal is
    // found through the subscription.
    const match = 'transaction_id = ? OR (? IS NOT NULL AND paddle_subscription_id = ?)';
    const sub = data.subscription_id ?? null;
    const license = await env.DB.prepare(`SELECT license_key, status FROM licenses WHERE ${match}`)
        .bind(data.transaction_id, sub, sub).first();
    if (!license) {
        console.error(`❌ No license for adjustment: ${label}`);
        return { statements: [] };
    }
    if (restoring && license.status !== 'chargeback') {
        console.log(`⚠️ Chargeback reversed, but license ${license.license_key} is ${license.status}: left as is`);
        return { statements: [] };
    }

    console.log(`✅ License ${license.license_key} -> ${newStatus} (${label})`);
    return {
        statements: [env.DB.prepare(
            `UPDATE licenses SET status = ?, updated_at = ? WHERE (${match})${restoring ? " AND status = 'chargeback'" : ''}`,
        ).bind(newStatus, nowIso(), data.transaction_id, sub, sub)],
    };
}

/**
 * The buyer's email, from Paddle's API: webhooks only carry customer_id.
 * Without PADDLE_API_KEY the license is still saved, without an email.
 * A failed lookup throws, so Paddle retries the webhook.
 */
async function customerEmail(env, customerId) {
    if (!customerId) return null;
    if (!env.PADDLE_API_KEY) {
        console.error(`❌ PADDLE_API_KEY is not set: no email for customer ${customerId}, so no license email`);
        return null;
    }
    return fetchCustomerEmail(customerId, { apiKey: env.PADDLE_API_KEY, environment: env.PADDLE_ENVIRONMENT });
}

// ============================================================================
// License email (on when RESEND_API_KEY and LICENSE_EMAIL_FROM are set)
// ============================================================================
// licenses.email_status: 'pending' -> 'sent', or 'failed' after
// MAX_EMAIL_ATTEMPTS or an error retrying can't fix. Missing settings and
// Resend 401/403 (bad key, unverified domain) don't count as attempts.
// Only active licenses are retried, so a refunded buyer isn't sent a dead key. NULL means no email is
// owed (manual licenses, rows from before migration 0002).

export const MAX_EMAIL_ATTEMPTS = 10;
const EMAIL_RETRY_BATCH = 25;
const EMAIL_RETRY_AFTER_MS = 30 * 60 * 1000;   // between attempts for one license
const EMAIL_FIRST_RETRY_MS = 5 * 60 * 1000;    // leave the webhook's own send alone

const emailConfigured = env => Boolean(env.RESEND_API_KEY && env.LICENSE_EMAIL_FROM);

/**
 * Send one license email through Resend.
 * @returns {Promise<{sent: boolean, error?: string, retryable?: boolean}>}
 */
export async function sendLicenseEmail(env, { email, licenseKey, licenseType, deviceLimit = 3, idempotencyKey }, fetchImpl = fetch) {
    if (!emailConfigured(env)) {
        return { sent: false, retryable: true, error: 'RESEND_API_KEY / LICENSE_EMAIL_FROM not configured' };
    }
    const plan = { lifetime: 'Lifetime', annual: 'Annual', monthly: 'Monthly' }[licenseType] || licenseType;
    const macs = deviceLimit === 1 ? '1 Mac' : `${deviceLimit} Macs`;
    const text = [
        'Thanks for buying Clipso Pro.',
        '',
        `Your license key (${plan}): ${licenseKey}`,
        '',
        'To activate: open Clipso from the menu bar, choose Activate License, and paste the key along with this email address.',
        `You can use it on up to ${macs}. Keep this email for your records.`,
    ].join('\n');
    try {
        const res = await fetchImpl('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
                // Paddle retries can re-run this; Resend drops duplicates by key.
                'Idempotency-Key': idempotencyKey,
            },
            body: JSON.stringify({
                from: env.LICENSE_EMAIL_FROM,
                to: [email],
                subject: 'Your Clipso Pro license key',
                text,
                ...(env.LICENSE_EMAIL_REPLY_TO ? { reply_to: env.LICENSE_EMAIL_REPLY_TO } : {}),
            }),
        });
        if (!res.ok) {
            const error = `Resend HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
            // A bad key or unverified domain is our setup, not this buyer:
            // keep retrying without using up attempts until it is fixed.
            if (res.status === 401 || res.status === 403) return { sent: false, retryable: true, setupProblem: true, error };
            // Other 4xx (e.g. 422, an address Resend rejects) won't get better.
            const retryable = res.status >= 500 || [408, 409, 429].includes(res.status);
            return { sent: false, retryable, error };
        }
        return { sent: true };
    } catch (err) {
        return { sent: false, retryable: true, error: `Resend request failed: ${err.message}` };
    }
}

/**
 * Send the license email for one license and record the outcome. Looks up
 * the buyer's email first if the license has none yet. A missing
 * configuration doesn't count as an attempt, so the email still goes out
 * once it is fixed. Only a pending email is sent unless `force` is set.
 */
export async function deliverLicenseEmail(env, licenseKey, { idempotencyKey, force = false } = {}) {
    const license = await getLicense(env, licenseKey);
    if (!license) return { sent: false, error: 'License not found' };
    if (!force && license.email_status !== 'pending') {
        return { sent: false, skipped: true, error: `No email pending (status ${license.email_status ?? 'none'})` };
    }
    if (!emailConfigured(env)) {
        console.log(`⚠️ License email for ${licenseKey} not sent: RESEND_API_KEY / LICENSE_EMAIL_FROM not configured`);
        return { sent: false, skipped: true, error: 'Email sending is not configured' };
    }

    let email = license.email;
    let result;
    if (!email) {
        if (!license.paddle_customer_id || !env.PADDLE_API_KEY) {
            console.log(`⚠️ License email for ${licenseKey} not sent: no email on file and no way to look it up`);
            return { sent: false, skipped: true, error: 'No email on file' };
        }
        try {
            email = await customerEmail(env, license.paddle_customer_id);
            await env.DB.prepare("UPDATE licenses SET email = ?, updated_at = ? WHERE id = ? AND email = ''")
                .bind(email, nowIso(), license.id).run();
        } catch (err) {
            result = { sent: false, retryable: true, error: `Customer lookup failed: ${err.message}` };
        }
    }

    result ??= await sendLicenseEmail(env, {
        email,
        licenseKey,
        licenseType: license.license_type,
        deviceLimit: license.device_limit,
        idempotencyKey: idempotencyKey ?? `license-${license.transaction_id}`,
    });

    const now = nowIso();
    if (result.sent) {
        console.log(`✅ License email sent for ${licenseKey}`);
        await env.DB.prepare(
            `UPDATE licenses SET email_status = 'sent', email_sent_at = ?, email_last_attempt_at = ?,
                 email_attempts = email_attempts + 1, email_error = NULL WHERE id = ?`,
        ).bind(now, now, license.id).run();
    } else if (result.setupProblem) {
        console.error(`❌ License email for ${licenseKey} failed, check the Resend setup: ${result.error}`);
        await env.DB.prepare(
            "UPDATE licenses SET email_last_attempt_at = ?, email_error = ?, email_status = 'pending' WHERE id = ?",
        ).bind(now, result.error, license.id).run();
    } else {
        console.error(`❌ License email for ${licenseKey} failed: ${result.error}`);
        await env.DB.prepare(
            `UPDATE licenses SET email_last_attempt_at = ?, email_attempts = email_attempts + 1, email_error = ?,
                 email_status = CASE WHEN ? OR email_attempts + 1 >= ? THEN 'failed' ELSE 'pending' END
             WHERE id = ?`,
        ).bind(now, result.error, result.retryable ? 0 : 1, MAX_EMAIL_ATTEMPTS, license.id).run();
    }
    return result;
}

/** Scheduled job: retry license emails still pending. */
export async function retryPendingEmails(env, now = Date.now()) {
    if (!emailConfigured(env)) {
        console.log('⚠️ License email retry skipped: RESEND_API_KEY / LICENSE_EMAIL_FROM not configured');
        return { attempted: 0, sent: 0 };
    }
    const { results } = await env.DB.prepare(
        `SELECT license_key FROM licenses
         WHERE email_status = 'pending' AND status = 'active' AND created_at < ?
           AND (email_last_attempt_at IS NULL OR email_last_attempt_at < ?)
         ORDER BY id LIMIT ?`,
    ).bind(new Date(now - EMAIL_FIRST_RETRY_MS).toISOString(), new Date(now - EMAIL_RETRY_AFTER_MS).toISOString(),
        EMAIL_RETRY_BATCH).all();

    let sent = 0;
    for (const { license_key } of results) {
        try {
            if ((await deliverLicenseEmail(env, license_key)).sent) sent++;
        } catch (err) {
            console.error(`❌ License email retry for ${license_key} errored:`, err);
        }
    }
    if (results.length) console.log(`🔄 License email retry: ${sent}/${results.length} sent`);
    return { attempted: results.length, sent };
}

/** Admin: send the license email again, optionally to a corrected address. */
async function resendLicenseEmail(request, env, licenseKey) {
    const denied = adminGate(request, env);
    if (denied) return denied;

    const license = await getLicense(env, licenseKey);
    if (!license) return json({ success: false, error: 'INVALID_LICENSE', message: 'License key not found' }, 404);

    const body = await readJson(request).catch(() => null);
    if (body === null) return json({ success: false, error: 'INVALID_JSON', message: 'Request body is not valid JSON' }, 400);
    if (body.email !== undefined) {
        const email = String(body.email).trim();
        if (!email.includes('@')) {
            return json({ success: false, error: 'MISSING_PARAMETERS', message: 'email must be a valid address' }, 400);
        }
        await env.DB.prepare('UPDATE licenses SET email = ?, updated_at = ? WHERE id = ?').bind(email, nowIso(), license.id).run();
    }

    // A fresh idempotency key: the point is to send again.
    const result = await deliverLicenseEmail(env, licenseKey, {
        idempotencyKey: `license-${license.transaction_id}-resend-${Date.now()}`,
        force: true,
    });
    if (result.skipped) return json({ success: false, error: 'EMAIL_NOT_SENT', message: result.error }, 409);
    if (!result.sent) return json({ success: false, error: 'EMAIL_FAILED', message: result.error }, 502);
    const { email } = await getLicense(env, licenseKey);
    return json({ success: true, email });
}

// ============================================================================
// Router
// ============================================================================

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, '') || '/';
        const method = request.method;

        if (method === 'OPTIONS') {
            return new Response(null, {
                status: 204,
                headers: {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
                    'Access-Control-Max-Age': '86400',
                },
            });
        }

        try {
            if (method === 'GET' && path === '/health') {
                return json({ status: 'ok', timestamp: nowIso() });
            }
            if (method === 'GET' && path === '/health/ready') {
                try {
                    await env.DB.prepare('SELECT 1').first();
                    return json({ status: 'ok', database: 'ok', timestamp: nowIso() });
                } catch (err) {
                    console.error('❌ Readiness check failed:', err.message);
                    return json({ status: 'degraded', database: 'error', timestamp: nowIso() }, 503);
                }
            }

            if (method === 'POST' && path === '/webhook/paddle') return paddleWebhook(request, env, ctx);

            const licenseRoutes = {
                '/api/licenses/activate': activate,
                '/api/licenses/validate': validate,
                '/api/licenses/deactivate': deactivate,
            };
            if (method === 'POST' && licenseRoutes[path]) {
                if (await rateLimited(env, request, path)) {
                    return json({ success: false, error: 'RATE_LIMITED', message: 'Too many requests, try again later' }, 429);
                }
                try {
                    return await licenseRoutes[path](request, env, ctx);
                } catch (err) {
                    if (err instanceof SyntaxError) {
                        return json({ success: false, error: 'INVALID_JSON', message: 'Request body is not valid JSON' }, 400);
                    }
                    throw err;
                }
            }

            if (method === 'POST' && path === '/api/admin/licenses') return createManualLicense(request, env);

            const resend = path.match(/^\/api\/admin\/licenses\/([^/]+)\/email$/);
            if (method === 'POST' && resend) return resendLicenseEmail(request, env, decodeURIComponent(resend[1]));

            const m = path.match(/^\/api\/licenses\/([^/]+)$/);
            if (method === 'GET' && m) return licenseInfo(request, env, decodeURIComponent(m[1]));

            return json({ success: false, error: 'NOT_FOUND' }, 404);
        } catch (err) {
            console.error('❌ Unhandled error:', err);
            return json({ success: false, error: 'INTERNAL_ERROR', message: 'An unexpected error occurred' }, 500);
        }
    },

    async scheduled(controller, env) {
        await retryPendingEmails(env, controller.scheduledTime);
    },
};
