// Clipso license server — Cloudflare Workers + D1.
//
// A port of backend/server.js (Express + PostgreSQL). The macOS app's
// requests and the JSON it reads back are unchanged:
//   POST /api/licenses/activate    { license_key, device_id, device_name?, device_model?, os_version?, app_version? }
//   POST /api/licenses/validate    { license_key, device_id }
//   POST /api/licenses/deactivate  { license_key, device_id }
//   GET  /api/licenses/:key        admin (Bearer ADMIN_TOKEN)
//   POST /api/admin/licenses       admin: issue a license by hand
//   POST /webhook/paddle           Paddle Billing notifications
//   GET  /health, /health/ready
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
            if (data.status !== 'completed') return { statements: [] };
            // A refund leaves the transaction "completed", so this must not undo it.
            return {
                statements: [env.DB.prepare(
                    "UPDATE licenses SET status = 'active', updated_at = ? WHERE transaction_id = ? AND status <> 'refunded'",
                ).bind(now, data.id)],
            };

        // Refunds and chargebacks. A refund made in Paddle starts as
        // pending_approval; only an approved, full refund revokes the license.
        // A partial refund keeps it. A reversed chargeback restores it.
        case 'adjustment.created':
        case 'adjustment.updated':
            return { statements: planAdjustment(env, data, now) };

        case 'subscription.activated':
            return { statements: [setStatus('active', data.id)] };

        // Paddle Billing spells it "canceled"; keep the old spelling too.
        case 'subscription.canceled':
        case 'subscription.cancelled':
            return { statements: [setStatus('cancelled', data.id)] };

        case 'subscription.past_due':
            return { statements: [setStatus('past_due', data.id)] };

        default:
            console.log(`⚠️ Unhandled event type: ${event.event_type}`);
            return { statements: [] };
    }
}

function planAdjustment(env, data, now) {
    if (!data.transaction_id || data.status !== 'approved') return [];
    const revoke = (data.action === 'refund' && data.type !== 'partial') || data.action === 'chargeback';
    if (revoke) {
        console.log(`↩️ License for ${data.transaction_id} revoked (${data.action} ${data.id})`);
        return [env.DB.prepare("UPDATE licenses SET status = 'refunded', updated_at = ? WHERE transaction_id = ?")
            .bind(now, data.transaction_id)];
    }
    if (data.action === 'chargeback_reverse') {
        return [env.DB.prepare("UPDATE licenses SET status = 'active', updated_at = ? WHERE transaction_id = ? AND status = 'refunded'")
            .bind(now, data.transaction_id)];
    }
    return [];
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
              paddle_customer_id, paddle_subscription_id, custom_data)
             VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
             ON CONFLICT (transaction_id) DO UPDATE SET status = 'active', updated_at = excluded.updated_at,
                 email = CASE WHEN licenses.email = '' THEN excluded.email ELSE licenses.email END`,
        ).bind(licenseKey, email ?? '', data.id, price.product_id ?? '', price.id ?? '', licenseType,
            data.created_at || now, expiresAt, data.customer_id ?? null, data.subscription_id ?? null,
            JSON.stringify(data.custom_data || {}))],
        afterCommit: email ? () => sendLicenseEmail(env, { email, licenseKey, licenseType, transactionId: data.id }) : null,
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
// License email (optional — on when RESEND_API_KEY and LICENSE_EMAIL_FROM are set)
// ============================================================================

export async function sendLicenseEmail(env, { email, licenseKey, licenseType, transactionId }, fetchImpl = fetch) {
    if (!env.RESEND_API_KEY || !env.LICENSE_EMAIL_FROM) {
        console.log('⚠️ License email not sent: RESEND_API_KEY / LICENSE_EMAIL_FROM not configured');
        return false;
    }
    const plan = { lifetime: 'Lifetime', annual: 'Annual', monthly: 'Monthly' }[licenseType] || licenseType;
    const text = [
        'Thanks for buying Clipso Pro.',
        '',
        `Your license key (${plan}): ${licenseKey}`,
        '',
        'To activate: open Clipso from the menu bar, choose Activate License, and paste the key along with this email address.',
        'You can use it on up to 3 Macs. Keep this email for your records.',
    ].join('\n');
    try {
        const res = await fetchImpl('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${env.RESEND_API_KEY}`,
                'Content-Type': 'application/json',
                // Paddle retries can re-run this; Resend drops duplicates by key.
                'Idempotency-Key': `license-${transactionId}`,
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
            console.error(`❌ License email failed: HTTP ${res.status} ${await res.text()}`);
            return false;
        }
        console.log(`✅ License email sent for transaction ${transactionId}`);
        return true;
    } catch (err) {
        console.error('❌ License email failed:', err.message);
        return false;
    }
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

            const m = path.match(/^\/api\/licenses\/([^/]+)$/);
            if (method === 'GET' && m) return licenseInfo(request, env, decodeURIComponent(m[1]));

            return json({ success: false, error: 'NOT_FOUND' }, 404);
        } catch (err) {
            console.error('❌ Unhandled error:', err);
            return json({ success: false, error: 'INTERNAL_ERROR', message: 'An unexpected error occurred' }, 500);
        }
    },
};
