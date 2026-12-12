/**
 * Clipso License Validation Server
 *
 * Handles:
 * - License activation and validation
 * - Device tracking and limits
 * - Paddle webhook events
 * - Periodic revalidation
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const pool = require('./db');
const { createAllowlist } = require('./paddle-ips');

const app = express();
const PORT = process.env.PORT || 3000;

// Only accept webhooks from Paddle's published IPs (fetched at runtime from
// GET https://api.paddle.com/ips, refreshed periodically). See paddle-ips.js.
const paddleIpAllowlist = createAllowlist();
app.locals.paddleIpAllowlist = paddleIpAllowlist;

// Behind Fly's proxy (and most PaaS load balancers): trust the first hop so
// req.ip / rate-limiting see the real client address, not the proxy's.
app.set('trust proxy', 1);

// Security headers. This is a JSON API, so the restrictive CSP default is fine.
app.use(helmet());
app.use(cors());

// The Paddle webhook signature is computed over the RAW request body, so that
// route must see the unparsed bytes. Register it before the JSON parser and
// capture the raw buffer for verification.
app.use('/webhook/paddle', express.raw({ type: '*/*', limit: '1mb' }));

app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: true, limit: '256kb' }));

// Request logging
app.use((req, res, next) => {
    console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
    next();
});

// Rate limiters — license endpoints are the brute-force surface (guessing keys).
const licenseLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: parseInt(process.env.RATE_LIMIT_MAX || '60', 10),
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'RATE_LIMITED', message: 'Too many requests, try again later' },
});

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Verify a Paddle (Billing) webhook signature.
 *
 * Paddle signs `${ts}:${rawRequestBody}` with HMAC-SHA256 using the
 * notification destination's secret. The signature MUST be checked against the
 * exact bytes received — hence express.raw() on this route.
 *
 * @param {Buffer} rawBody  unparsed request body
 * @param {string} signatureHeader  value of the `Paddle-Signature` header
 */
function verifyPaddleSignature(rawBody, signatureHeader) {
    const secret = process.env.PADDLE_WEBHOOK_SECRET;
    if (!secret) {
        console.error('PADDLE_WEBHOOK_SECRET is not set — rejecting webhook');
        return false;
    }
    if (!signatureHeader || !Buffer.isBuffer(rawBody)) {
        return false;
    }

    let ts, h1;
    signatureHeader.split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx === -1) return;
        const key = part.slice(0, idx);
        const value = part.slice(idx + 1);
        if (key === 'ts') ts = value;
        if (key === 'h1') h1 = value;
    });

    if (!ts || !h1) {
        return false;
    }

    // Reject stale signatures (replay protection) — 5 minute window.
    const age = Math.abs(Date.now() / 1000 - Number(ts));
    if (!Number.isFinite(age) || age > 300) {
        console.error('Webhook signature timestamp outside tolerance');
        return false;
    }

    const expected = crypto
        .createHmac('sha256', secret)
        .update(`${ts}:${rawBody.toString('utf8')}`)
        .digest('hex');

    const a = Buffer.from(h1, 'hex');
    const b = Buffer.from(expected, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Generate license key from transaction
 */
function generateLicenseKey(transactionId) {
    // Format: CLIPSO-XXXX-XXXX-XXXX-XXXX
    const hash = crypto.createHash('sha256').update(transactionId).digest('hex');
    const parts = hash.substring(0, 16).match(/.{1,4}/g);
    return `CLIPSO-${parts.join('-').toUpperCase()}`;
}

// Days a subscription license stays valid past its paid period, so a renewal
// that lands a little after the period ends doesn't lock the customer out.
const SUBSCRIPTION_GRACE_DAYS = parseInt(process.env.SUBSCRIPTION_GRACE_DAYS || '3', 10);

/**
 * Expiry for a subscription license: the end of the billing period Paddle
 * says this transaction pays for, plus a grace window. Falls back to one
 * interval from now if the payload has no billing_period.
 */
function subscriptionExpiry(data, billingCycle) {
    const grace = SUBSCRIPTION_GRACE_DAYS * 24 * 60 * 60 * 1000;
    const endsAt = data.billing_period?.ends_at ? new Date(data.billing_period.ends_at) : null;
    if (endsAt && !Number.isNaN(endsAt.getTime())) {
        return new Date(endsAt.getTime() + grace);
    }
    const days = { day: 1, week: 7, month: 31, year: 366 }[billingCycle?.interval] || 366;
    const frequency = billingCycle?.frequency || 1;
    return new Date(Date.now() + days * frequency * 24 * 60 * 60 * 1000 + grace);
}

/**
 * Check if license is valid and not expired
 */
async function checkLicenseStatus(license) {
    if (license.status !== 'active') {
        return { valid: false, reason: 'license_inactive' };
    }

    // Check expiration for subscription licenses
    if (license.expires_at) {
        const now = new Date();
        const expiresAt = new Date(license.expires_at);
        if (now > expiresAt) {
            return { valid: false, reason: 'license_expired' };
        }
    }

    return { valid: true };
}

// ============================================================================
// API ENDPOINTS
// ============================================================================

/**
 * Liveness check — always 200 while the process is up. Used by Fly's HTTP
 * health check; must not depend on the database or a brief DB blip would pull
 * the whole service out of rotation.
 */
app.get('/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

/**
 * Readiness check — verifies the database is reachable.
 */
app.get('/health/ready', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ status: 'ok', database: 'ok', timestamp: new Date().toISOString() });
    } catch (error) {
        console.error('Readiness check failed:', error.message);
        res.status(503).json({ status: 'degraded', database: 'error', timestamp: new Date().toISOString() });
    }
});

/**
 * Activate license on a device
 * POST /api/licenses/activate
 */
app.post('/api/licenses/activate', licenseLimiter, async (req, res) => {
    const { license_key, device_id, device_name, device_model, os_version, app_version } = req.body;

    if (!license_key || !device_id) {
        return res.status(400).json({
            success: false,
            error: 'MISSING_PARAMETERS',
            message: 'license_key and device_id are required'
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Get license
        const licenseResult = await client.query(
            'SELECT * FROM licenses WHERE license_key = $1',
            [license_key]
        );

        if (licenseResult.rows.length === 0) {
            await client.query('ROLLBACK');

            // Log failed validation
            await logValidation(license_key, device_id, 'invalid_key', req.ip);

            return res.status(404).json({
                success: false,
                error: 'INVALID_LICENSE',
                message: 'License key not found'
            });
        }

        const license = licenseResult.rows[0];

        // Check license status
        const statusCheck = await checkLicenseStatus(license);
        if (!statusCheck.valid) {
            await client.query('ROLLBACK');
            await logValidation(license_key, device_id, statusCheck.reason, req.ip);

            return res.status(403).json({
                success: false,
                error: statusCheck.reason.toUpperCase(),
                message: `License is ${statusCheck.reason.replace('_', ' ')}`
            });
        }

        // Check if device is already activated
        const deviceResult = await client.query(
            'SELECT * FROM devices WHERE license_id = $1 AND device_id = $2',
            [license.id, device_id]
        );

        if (deviceResult.rows.length > 0) {
            const device = deviceResult.rows[0];

            if (device.is_active) {
                // Update last_seen
                await client.query(
                    'UPDATE devices SET last_seen = CURRENT_TIMESTAMP WHERE id = $1',
                    [device.id]
                );

                await client.query('COMMIT');

                return res.json({
                    success: true,
                    message: 'Device already activated',
                    license_type: license.license_type,
                    expires_at: license.expires_at,
                    device_id: device.device_id
                });
            } else {
                // Reactivate device
                await client.query(
                    'UPDATE devices SET is_active = TRUE, last_seen = CURRENT_TIMESTAMP, deactivated_at = NULL WHERE id = $1',
                    [device.id]
                );

                await client.query('COMMIT');

                return res.json({
                    success: true,
                    message: 'Device reactivated',
                    license_type: license.license_type,
                    expires_at: license.expires_at,
                    device_id: device.device_id
                });
            }
        }

        // Check device limit
        const activeDevicesResult = await client.query(
            'SELECT COUNT(*) as count FROM devices WHERE license_id = $1 AND is_active = TRUE',
            [license.id]
        );

        const activeDeviceCount = parseInt(activeDevicesResult.rows[0].count);

        if (activeDeviceCount >= license.device_limit) {
            await client.query('ROLLBACK');
            await logValidation(license_key, device_id, 'device_limit_exceeded', req.ip);

            return res.status(403).json({
                success: false,
                error: 'DEVICE_LIMIT_EXCEEDED',
                message: `Maximum ${license.device_limit} devices allowed. Deactivate a device to continue.`,
                devices_used: activeDeviceCount,
                devices_limit: license.device_limit
            });
        }

        // Activate new device
        await client.query(
            `INSERT INTO devices
            (license_id, device_id, device_name, device_model, os_version, app_version, ip_address)
            VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [license.id, device_id, device_name, device_model, os_version, app_version, req.ip]
        );

        // Update license last_validated
        await client.query(
            'UPDATE licenses SET last_validated = CURRENT_TIMESTAMP WHERE id = $1',
            [license.id]
        );

        await client.query('COMMIT');
        await logValidation(license_key, device_id, 'success', req.ip);

        res.json({
            success: true,
            message: 'Device activated successfully',
            license_type: license.license_type,
            expires_at: license.expires_at,
            devices_used: activeDeviceCount + 1,
            devices_limit: license.device_limit
        });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Activation error:', error);
        res.status(500).json({
            success: false,
            error: 'SERVER_ERROR',
            message: 'Failed to activate license'
        });
    } finally {
        client.release();
    }
});

/**
 * Validate license (for periodic revalidation)
 * POST /api/licenses/validate
 */
app.post('/api/licenses/validate', licenseLimiter, async (req, res) => {
    const { license_key, device_id } = req.body;

    if (!license_key || !device_id) {
        return res.status(400).json({
            success: false,
            error: 'MISSING_PARAMETERS',
            message: 'license_key and device_id are required'
        });
    }

    try {
        // Get license
        const licenseResult = await pool.query(
            'SELECT * FROM licenses WHERE license_key = $1',
            [license_key]
        );

        if (licenseResult.rows.length === 0) {
            await logValidation(license_key, device_id, 'invalid_key', req.ip);
            return res.status(404).json({
                success: false,
                error: 'INVALID_LICENSE',
                message: 'License key not found',
                valid: false
            });
        }

        const license = licenseResult.rows[0];

        // Check license status
        const statusCheck = await checkLicenseStatus(license);
        if (!statusCheck.valid) {
            await logValidation(license_key, device_id, statusCheck.reason, req.ip);
            return res.json({
                success: false,
                error: statusCheck.reason.toUpperCase(),
                message: `License is ${statusCheck.reason.replace('_', ' ')}`,
                valid: false
            });
        }

        // Check if device is activated
        const deviceResult = await pool.query(
            'SELECT * FROM devices WHERE license_id = $1 AND device_id = $2 AND is_active = TRUE',
            [license.id, device_id]
        );

        if (deviceResult.rows.length === 0) {
            await logValidation(license_key, device_id, 'device_not_activated', req.ip);
            return res.json({
                success: false,
                error: 'DEVICE_NOT_ACTIVATED',
                message: 'This device is not activated for this license',
                valid: false
            });
        }

        // Update last_seen and last_validated
        await pool.query(
            'UPDATE devices SET last_seen = CURRENT_TIMESTAMP WHERE id = $1',
            [deviceResult.rows[0].id]
        );

        await pool.query(
            'UPDATE licenses SET last_validated = CURRENT_TIMESTAMP WHERE id = $1',
            [license.id]
        );

        await logValidation(license_key, device_id, 'success', req.ip);

        res.json({
            success: true,
            valid: true,
            license_type: license.license_type,
            expires_at: license.expires_at,
            email: license.email
        });

    } catch (error) {
        console.error('Validation error:', error);
        res.status(500).json({
            success: false,
            error: 'SERVER_ERROR',
            message: 'Failed to validate license',
            valid: false
        });
    }
});

/**
 * Deactivate device
 * POST /api/licenses/deactivate
 */
app.post('/api/licenses/deactivate', licenseLimiter, async (req, res) => {
    const { license_key, device_id } = req.body;

    if (!license_key || !device_id) {
        return res.status(400).json({
            success: false,
            error: 'MISSING_PARAMETERS',
            message: 'license_key and device_id are required'
        });
    }

    try {
        // Get license
        const licenseResult = await pool.query(
            'SELECT * FROM licenses WHERE license_key = $1',
            [license_key]
        );

        if (licenseResult.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'INVALID_LICENSE',
                message: 'License key not found'
            });
        }

        const license = licenseResult.rows[0];

        // Deactivate device
        const result = await pool.query(
            `UPDATE devices
            SET is_active = FALSE, deactivated_at = CURRENT_TIMESTAMP
            WHERE license_id = $1 AND device_id = $2 AND is_active = TRUE
            RETURNING *`,
            [license.id, device_id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'DEVICE_NOT_FOUND',
                message: 'Device not found or already deactivated'
            });
        }

        res.json({
            success: true,
            message: 'Device deactivated successfully'
        });

    } catch (error) {
        console.error('Deactivation error:', error);
        res.status(500).json({
            success: false,
            error: 'SERVER_ERROR',
            message: 'Failed to deactivate device'
        });
    }
});

/**
 * Require a bearer token matching ADMIN_TOKEN. Guards endpoints that expose
 * customer data (email, device list). If ADMIN_TOKEN is unset the endpoint is
 * disabled rather than left open.
 */
function requireAdmin(req, res, next) {
    const expected = process.env.ADMIN_TOKEN;
    if (!expected) {
        return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    }
    const provided = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).json({ success: false, error: 'UNAUTHORIZED' });
    }
    next();
}

/**
 * Get license info (including activated devices) — admin only.
 * GET /api/licenses/:license_key
 */
app.get('/api/licenses/:license_key', requireAdmin, async (req, res) => {
    const { license_key } = req.params;

    try {
        // Get license with devices
        const result = await pool.query(
            `SELECT
                l.*,
                json_agg(
                    json_build_object(
                        'device_id', d.device_id,
                        'device_name', d.device_name,
                        'device_model', d.device_model,
                        'activated_at', d.activated_at,
                        'last_seen', d.last_seen,
                        'is_active', d.is_active
                    )
                ) FILTER (WHERE d.id IS NOT NULL) as devices
            FROM licenses l
            LEFT JOIN devices d ON l.id = d.license_id AND d.is_active = TRUE
            WHERE l.license_key = $1
            GROUP BY l.id`,
            [license_key]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'INVALID_LICENSE',
                message: 'License key not found'
            });
        }

        const license = result.rows[0];
        const statusCheck = await checkLicenseStatus(license);

        res.json({
            success: true,
            license: {
                license_key: license.license_key,
                email: license.email,
                license_type: license.license_type,
                status: license.status,
                valid: statusCheck.valid,
                purchased_at: license.purchased_at,
                expires_at: license.expires_at,
                device_limit: license.device_limit,
                devices: license.devices || [],
                devices_used: license.devices ? license.devices.length : 0
            }
        });

    } catch (error) {
        console.error('License info error:', error);
        res.status(500).json({
            success: false,
            error: 'SERVER_ERROR',
            message: 'Failed to retrieve license info'
        });
    }
});

/**
 * Paddle webhook handler
 * POST /webhook/paddle
 */
app.post('/webhook/paddle', (req, res, next) => paddleIpAllowlist.middleware(req, res, next), async (req, res) => {
    // req.body is a Buffer here (express.raw was mounted on this path).
    if (!verifyPaddleSignature(req.body, req.headers['paddle-signature'])) {
        console.error('Invalid webhook signature');
        return res.status(401).json({ error: 'Invalid signature' });
    }

    let event;
    try {
        event = JSON.parse(req.body.toString('utf8'));
    } catch (err) {
        console.error('Webhook body is not valid JSON');
        return res.status(400).json({ error: 'Invalid payload' });
    }

    const eventType = event.event_type;
    const eventId = event.event_id;

    console.log(`Received Paddle webhook: ${eventType} (${eventId})`);

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Check if event already processed
        const existingEvent = await client.query(
            'SELECT id FROM webhook_events WHERE event_id = $1',
            [eventId]
        );

        if (existingEvent.rows.length > 0) {
            console.log(`Event ${eventId} already processed, skipping`);
            await client.query('ROLLBACK');
            return res.json({ received: true, message: 'Event already processed' });
        }

        // Log webhook event
        await client.query(
            `INSERT INTO webhook_events (event_id, event_type, transaction_id, customer_id, subscription_id, payload)
            VALUES ($1, $2, $3, $4, $5, $6)`,
            [
                eventId,
                eventType,
                event.data?.id,
                event.data?.customer_id,
                event.data?.subscription_id,
                JSON.stringify(event)
            ]
        );

        // Process event based on type
        switch (eventType) {
            case 'transaction.completed':
                await handleTransactionCompleted(client, event);
                break;

            case 'transaction.updated':
                await handleTransactionUpdated(client, event);
                break;

            case 'subscription.activated':
                await handleSubscriptionActivated(client, event);
                break;

            // Paddle Billing spells it "canceled". Keep the old spelling too.
            case 'subscription.canceled':
            case 'subscription.cancelled':
                await handleSubscriptionCancelled(client, event);
                break;

            case 'subscription.past_due':
                await handleSubscriptionPastDue(client, event);
                break;

            default:
                console.log(`Unhandled event type: ${eventType}`);
        }

        // Mark event as processed
        await client.query(
            'UPDATE webhook_events SET processed = TRUE, processed_at = CURRENT_TIMESTAMP WHERE event_id = $1',
            [eventId]
        );

        await client.query('COMMIT');

        res.json({ received: true });

    } catch (error) {
        await client.query('ROLLBACK');
        console.error('Webhook processing error:', error);

        // Log error in webhook_events
        await pool.query(
            'UPDATE webhook_events SET error = $1 WHERE event_id = $2',
            [error.message, eventId]
        );

        res.status(500).json({ error: 'Webhook processing failed' });
    } finally {
        client.release();
    }
});

// ============================================================================
// WEBHOOK EVENT HANDLERS
// ============================================================================

async function handleTransactionCompleted(client, event) {
    const data = event.data;
    const transactionId = data.id;
    const customerId = data.customer_id;
    const customerEmail = data.customer?.email;

    // Extract product and price info
    const items = data.items || [];
    if (items.length === 0) {
        console.error('No items in transaction');
        return;
    }

    const firstItem = items[0];
    const productId = firstItem.price?.product_id;
    const priceId = firstItem.price?.id;
    const billingCycle = firstItem.price?.billing_cycle;

    // Determine license type
    let licenseType = 'lifetime';
    let expiresAt = null;

    if (billingCycle) {
        if (billingCycle.interval === 'year') {
            licenseType = 'annual';
        } else if (billingCycle.interval === 'month') {
            licenseType = 'monthly';
        }
        expiresAt = subscriptionExpiry(data, billingCycle);
    }

    // Subscription renewal: Paddle creates a new transaction every billing
    // period. Extend the license the customer already has instead of minting
    // a second key they never receive.
    if (data.subscription_id) {
        const existing = await client.query(
            `SELECT id, license_key FROM licenses
             WHERE paddle_subscription_id = $1 AND transaction_id <> $2
             ORDER BY created_at ASC LIMIT 1`,
            [data.subscription_id, transactionId]
        );
        if (existing.rows.length > 0) {
            await client.query(
                `UPDATE licenses
                 SET status = 'active',
                     expires_at = GREATEST(COALESCE(expires_at, $1::timestamptz), $1::timestamptz),
                     updated_at = CURRENT_TIMESTAMP
                 WHERE id = $2`,
                [expiresAt, existing.rows[0].id]
            );
            console.log(`License ${existing.rows[0].license_key} renewed until ${expiresAt?.toISOString?.() || expiresAt} (transaction ${transactionId})`);
            return;
        }
    }

    // Generate license key
    const licenseKey = generateLicenseKey(transactionId);

    // Create license
    await client.query(
        `INSERT INTO licenses
        (license_key, email, transaction_id, product_id, price_id, license_type, status, purchased_at, expires_at, paddle_customer_id, paddle_subscription_id, custom_data)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (transaction_id) DO UPDATE
        SET status = 'active', updated_at = CURRENT_TIMESTAMP`,
        [
            licenseKey,
            customerEmail,
            transactionId,
            productId,
            priceId,
            licenseType,
            'active',
            data.created_at,
            expiresAt,
            customerId,
            data.subscription_id,
            JSON.stringify(data.custom_data || {})
        ]
    );

    console.log(`License created: ${licenseKey} for ${customerEmail} (type: ${licenseType})`);

    // TODO: Send email with license key to customer
    // You would integrate with an email service here (SendGrid, AWS SES, etc.)
}

async function handleTransactionUpdated(client, event) {
    const data = event.data;
    const transactionId = data.id;

    // Paddle doesn't guarantee delivery order, so an older update (status
    // "paid", "billed", ...) can arrive after transaction.completed. Only a
    // completed status changes anything here; other statuses would wrongly
    // switch an active license off. Lifecycle changes come from the
    // subscription.* events instead.
    if (data.status !== 'completed') return;

    await client.query(
        "UPDATE licenses SET status = 'active', updated_at = CURRENT_TIMESTAMP WHERE transaction_id = $1",
        [transactionId]
    );
}

async function handleSubscriptionActivated(client, event) {
    const data = event.data;
    const subscriptionId = data.id;

    // Update license status
    await client.query(
        'UPDATE licenses SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE paddle_subscription_id = $2',
        ['active', subscriptionId]
    );
}

async function handleSubscriptionCancelled(client, event) {
    const data = event.data;
    const subscriptionId = data.id;

    // Update license status
    await client.query(
        'UPDATE licenses SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE paddle_subscription_id = $2',
        ['cancelled', subscriptionId]
    );
}

async function handleSubscriptionPastDue(client, event) {
    const data = event.data;
    const subscriptionId = data.id;

    // Update license status
    await client.query(
        'UPDATE licenses SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE paddle_subscription_id = $2',
        ['past_due', subscriptionId]
    );
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

async function logValidation(licenseKey, deviceId, result, ipAddress) {
    try {
        await pool.query(
            'INSERT INTO validation_logs (license_key, device_id, validation_result, ip_address) VALUES ($1, $2, $3, $4)',
            [licenseKey, deviceId, result, ipAddress]
        );
    } catch (error) {
        console.error('Failed to log validation:', error);
    }
}

// ============================================================================
// ERROR HANDLING
// ============================================================================

app.use((err, req, res, next) => {
    console.error('Unhandled error:', err);
    res.status(500).json({
        success: false,
        error: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred'
    });
});

// ============================================================================
// START SERVER
// ============================================================================

// Only bind a port when run directly (`node server.js`). Under Jest the app is
// imported and driven via supertest without a live socket.
if (require.main === module) {
    // Warm the Paddle IP allowlist so the first webhook doesn't wait on it.
    paddleIpAllowlist.refresh();

    const server = app.listen(PORT, () => {
        console.log(`🚀 Clipso License Server running on port ${PORT}`);
        console.log(`📝 Environment: ${process.env.NODE_ENV || 'development'}`);
        console.log(`🔌 Database: ${process.env.DATABASE_URL ? 'DATABASE_URL' : (process.env.DB_HOST || 'localhost')}`);
    });

    const shutdown = (signal) => {
        console.log(`${signal} received, closing server...`);
        server.close(() => {
            pool.end().finally(() => process.exit(0));
        });
        // Failsafe if connections hang.
        setTimeout(() => process.exit(0), 10000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = app; // For testing
module.exports.subscriptionExpiry = subscriptionExpiry;
