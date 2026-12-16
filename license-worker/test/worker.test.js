import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createHash } from 'node:crypto';
import worker, { generateLicenseKey, subscriptionExpiry, sendLicenseEmail } from '../src/index.js';
import { verifyPaddleSignature, parseCidr, ipInList, createAllowlist, endpointsFor, fetchCustomerEmail } from '../src/paddle.js';
import { createD1 } from './d1-shim.js';

// The Worker logs with console.*; keep test output to the runner's report.
if (!process.env.DEBUG) { console.log = () => {}; console.error = () => {}; }

const SECRET = 'pdl_ntfset_test_secret';
const ADMIN = 'admin-token-123';
const PADDLE_IP = '34.232.58.13';

function makeEnv(overrides = {}) {
    return {
        DB: createD1(),
        PADDLE_WEBHOOK_SECRET: SECRET,
        ADMIN_TOKEN: ADMIN,
        // IP allowlist is exercised separately; the module-level cache would
        // otherwise try the real network here.
        PADDLE_WEBHOOK_IP_ALLOWLIST: 'off',
        SUBSCRIPTION_GRACE_DAYS: '3',
        ...overrides,
    };
}

const ctx = { waitUntil: () => {} };

async function call(env, method, path, { body, headers = {}, raw } = {}) {
    const init = { method, headers: { 'CF-Connecting-IP': '203.0.113.9', ...headers } };
    if (raw !== undefined) init.body = raw;
    else if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers['Content-Type'] = 'application/json';
    }
    const res = await worker.fetch(new Request(`https://api.clipso.app${path}`, init), env, ctx);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
}

function sign(raw, ts = Math.floor(Date.now() / 1000)) {
    const h1 = createHmac('sha256', SECRET).update(`${ts}:${raw}`).digest('hex');
    return `ts=${ts};h1=${h1}`;
}

async function sendEvent(env, event) {
    const raw = JSON.stringify(event);
    return call(env, 'POST', '/webhook/paddle', { raw, headers: { 'Paddle-Signature': sign(raw), 'Content-Type': 'application/json' } });
}

let n = 0;
// Shaped like Paddle's real transaction.completed: customer_id, no customer object.
function txnEvent({ txn = `txn_${++n}`, sub = null, interval = null, endsAt = null, customer = 'ctm_01buyer', type = 'transaction.completed' } = {}) {
    return {
        event_id: `evt_${++n}`,
        event_type: type,
        data: {
            id: txn,
            status: 'completed',
            customer_id: customer,
            subscription_id: sub,
            created_at: '2026-12-12T10:00:00Z',
            billing_period: endsAt ? { starts_at: '2026-12-12T10:00:00Z', ends_at: endsAt } : null,
            items: [{ price: { id: 'pri_x', product_id: 'pro_x', billing_cycle: interval ? { interval, frequency: 1 } : null } }],
        },
    };
}

/** Swap globalThis.fetch for one test. handler(url, init) returns { status, body }. */
async function withFetch(handler, fn) {
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        const { status = 200, body = {} } = await handler(String(url), init);
        return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
    };
    try { return await fn(calls); } finally { globalThis.fetch = realFetch; }
}

const paddleCustomer = (email = 'buyer@example.com') => async url =>
    url.startsWith('https://api.paddle.com/customers/') ? { body: { data: { id: url.split('/').pop(), email } } } : { status: 500 };

async function seedLicense(env, { key = 'CLIPSO-AAAA-BBBB-CCCC-DDDD', status = 'active', expires = null, limit = 3 } = {}) {
    await env.DB.prepare(
        `INSERT INTO licenses (license_key, email, transaction_id, product_id, price_id, license_type, status, device_limit, purchased_at, expires_at)
         VALUES (?, 'a@b.c', ?, 'p', 'pr', 'lifetime', ?, ?, '2026-01-01T00:00:00.000Z', ?)`,
    ).bind(key, `t_${key}`, status, limit, expires).run();
    return key;
}

// ---------------------------------------------------------------------------

describe('Health and routing', () => {
    test('GET /health', async () => {
        const r = await call(makeEnv(), 'GET', '/health');
        assert.equal(r.status, 200);
        assert.equal(r.body.status, 'ok');
    });
    test('GET /health/ready checks D1', async () => {
        const r = await call(makeEnv(), 'GET', '/health/ready');
        assert.equal(r.body.database, 'ok');
    });
    test('unknown path -> 404', async () => {
        assert.equal((await call(makeEnv(), 'GET', '/nope')).status, 404);
    });
});

describe('Input validation', () => {
    for (const path of ['/api/licenses/activate', '/api/licenses/validate', '/api/licenses/deactivate']) {
        test(`${path} -> 400 without license_key`, async () => {
            const r = await call(makeEnv(), 'POST', path, { body: { device_id: 'd' } });
            assert.equal(r.status, 400);
            assert.equal(r.body.error, 'MISSING_PARAMETERS');
        });
        test(`${path} -> 400 without device_id`, async () => {
            const r = await call(makeEnv(), 'POST', path, { body: { license_key: 'k' } });
            assert.equal(r.status, 400);
        });
    }
    test('bad JSON -> 400', async () => {
        const r = await call(makeEnv(), 'POST', '/api/licenses/activate', { raw: '{nope', headers: { 'Content-Type': 'application/json' } });
        assert.equal(r.status, 400);
        assert.equal(r.body.error, 'INVALID_JSON');
    });
    test('rate limiter blocks with 429', async () => {
        const env = makeEnv({ LICENSE_LIMITER: { limit: async () => ({ success: false }) } });
        const r = await call(env, 'POST', '/api/licenses/validate', { body: { license_key: 'k', device_id: 'd' } });
        assert.equal(r.status, 429);
    });
});

describe('Activation lifecycle', () => {
    let env, key;
    beforeEach(async () => { env = makeEnv(); key = await seedLicense(env, { limit: 2 }); });

    test('unknown key -> 404 and logs the attempt', async () => {
        const r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: 'CLIPSO-NOPE', device_id: 'd1' } });
        assert.equal(r.status, 404);
        assert.equal(r.body.error, 'INVALID_LICENSE');
        const log = await env.DB.prepare('SELECT validation_result FROM validation_logs').first();
        assert.equal(log.validation_result, 'invalid_key');
    });

    test('activate, re-activate, validate, limit, deactivate, reactivate', async () => {
        let r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-1', device_name: 'MBP' } });
        assert.equal(r.status, 200);
        assert.equal(r.body.message, 'Device activated successfully');
        assert.equal(r.body.license_type, 'lifetime');
        assert.equal(r.body.expires_at, null);
        assert.equal(r.body.devices_used, 1);
        assert.equal(r.body.devices_limit, 2);

        r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-1' } });
        assert.equal(r.body.message, 'Device already activated');

        r = await call(env, 'POST', '/api/licenses/validate', { body: { license_key: key, device_id: 'mac-1' } });
        assert.equal(r.status, 200);
        assert.equal(r.body.valid, true);
        assert.equal(r.body.email, 'a@b.c');

        r = await call(env, 'POST', '/api/licenses/validate', { body: { license_key: key, device_id: 'mac-9' } });
        assert.equal(r.body.valid, false);
        assert.equal(r.body.error, 'DEVICE_NOT_ACTIVATED');

        r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-2' } });
        assert.equal(r.body.devices_used, 2);

        r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-3' } });
        assert.equal(r.status, 403);
        assert.equal(r.body.error, 'DEVICE_LIMIT_EXCEEDED');
        assert.equal(r.body.devices_used, 2);

        r = await call(env, 'POST', '/api/licenses/deactivate', { body: { license_key: key, device_id: 'mac-1' } });
        assert.equal(r.body.success, true);
        r = await call(env, 'POST', '/api/licenses/deactivate', { body: { license_key: key, device_id: 'mac-1' } });
        assert.equal(r.status, 404);
        assert.equal(r.body.error, 'DEVICE_NOT_FOUND');

        r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-3' } });
        assert.equal(r.body.success, true);

        // mac-1 was deactivated and the license is full again: reactivating must respect the limit.
        r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-1' } });
        assert.equal(r.status, 403);
        assert.equal(r.body.error, 'DEVICE_LIMIT_EXCEEDED');

        await call(env, 'POST', '/api/licenses/deactivate', { body: { license_key: key, device_id: 'mac-3' } });
        r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-1' } });
        assert.equal(r.body.message, 'Device reactivated');
    });

    test('inactive license -> 403 on activate, valid:false on validate', async () => {
        const k = await seedLicense(env, { key: 'CLIPSO-CANC-ELED-0000-0000', status: 'cancelled' });
        let r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: k, device_id: 'd' } });
        assert.equal(r.status, 403);
        assert.equal(r.body.error, 'LICENSE_INACTIVE');
        r = await call(env, 'POST', '/api/licenses/validate', { body: { license_key: k, device_id: 'd' } });
        assert.equal(r.status, 200);
        assert.equal(r.body.valid, false);
    });

    test('expired license is refused', async () => {
        const k = await seedLicense(env, { key: 'CLIPSO-EXPI-RED0-0000-0000', expires: '2020-01-01T00:00:00.000Z' });
        const r = await call(env, 'POST', '/api/licenses/activate', { body: { license_key: k, device_id: 'd' } });
        assert.equal(r.body.error, 'LICENSE_EXPIRED');
    });
});

describe('Admin', () => {
    test('disabled (404) when ADMIN_TOKEN is unset', async () => {
        const r = await call(makeEnv({ ADMIN_TOKEN: undefined }), 'GET', '/api/licenses/X');
        assert.equal(r.status, 404);
    });
    test('401 without or with a wrong token', async () => {
        const env = makeEnv();
        assert.equal((await call(env, 'GET', '/api/licenses/X')).status, 401);
        assert.equal((await call(env, 'GET', '/api/licenses/X', { headers: { Authorization: 'Bearer nope' } })).status, 401);
    });
    test('issue a manual license, then read it back with devices', async () => {
        const env = makeEnv();
        const auth = { Authorization: `Bearer ${ADMIN}` };
        let r = await call(env, 'POST', '/api/admin/licenses', { body: { email: 'friend@example.com' }, headers: auth });
        assert.equal(r.status, 201);
        const key = r.body.license_key;
        assert.match(key, /^CLIPSO-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
        await call(env, 'POST', '/api/licenses/activate', { body: { license_key: key, device_id: 'mac-1' } });
        r = await call(env, 'GET', `/api/licenses/${key}`, { headers: auth });
        assert.equal(r.body.license.email, 'friend@example.com');
        assert.equal(r.body.license.valid, true);
        assert.equal(r.body.license.devices_used, 1);
        assert.equal(r.body.license.devices[0].is_active, true);
    });
    test('manual license rejects a bad email or type', async () => {
        const env = makeEnv();
        const auth = { Authorization: `Bearer ${ADMIN}` };
        assert.equal((await call(env, 'POST', '/api/admin/licenses', { body: { email: 'x' }, headers: auth })).status, 400);
        assert.equal((await call(env, 'POST', '/api/admin/licenses', { body: { email: 'a@b.c', license_type: 'forever' }, headers: auth })).status, 400);
    });
});

describe('Paddle webhook', () => {
    test('rejects a missing or bad signature', async () => {
        const env = makeEnv();
        const raw = JSON.stringify(txnEvent());
        assert.equal((await call(env, 'POST', '/webhook/paddle', { raw })).status, 401);
        assert.equal((await call(env, 'POST', '/webhook/paddle', { raw, headers: { 'Paddle-Signature': `ts=${Math.floor(Date.now() / 1000)};h1=deadbeef` } })).status, 401);
    });

    test('rejects a stale signature (replay)', async () => {
        const env = makeEnv();
        const raw = JSON.stringify(txnEvent());
        const r = await call(env, 'POST', '/webhook/paddle', { raw, headers: { 'Paddle-Signature': sign(raw, Math.floor(Date.now() / 1000) - 3600) } });
        assert.equal(r.status, 401);
    });

    test('rejects everything when PADDLE_WEBHOOK_SECRET is unset', async () => {
        const env = makeEnv({ PADDLE_WEBHOOK_SECRET: undefined });
        assert.equal((await sendEvent(env, txnEvent())).status, 401);
    });

    test('one-time purchase creates a lifetime license with the expected key', async () => {
        const env = makeEnv({ PADDLE_API_KEY: 'pdl_live_apikey_x' });
        const ev = txnEvent({ txn: 'txn_life' });
        const r = await withFetch(paddleCustomer(), async calls => {
            const res = await sendEvent(env, ev);
            assert.equal(calls.length, 1);
            assert.equal(calls[0].url, 'https://api.paddle.com/customers/ctm_01buyer');
            assert.equal(calls[0].init.headers.Authorization, 'Bearer pdl_live_apikey_x');
            return res;
        });
        assert.equal(r.status, 200);
        const lic = await env.DB.prepare('SELECT * FROM licenses WHERE transaction_id = ?').bind('txn_life').first();
        assert.equal(lic.license_type, 'lifetime');
        assert.equal(lic.expires_at, null);
        assert.equal(lic.email, 'buyer@example.com');
        // Same key the Express server would have produced for this transaction.
        const hash = createHash('sha256').update('txn_life').digest('hex');
        assert.equal(lic.license_key, `CLIPSO-${hash.substring(0, 16).match(/.{1,4}/g).join('-').toUpperCase()}`);
        const evRow = await env.DB.prepare('SELECT processed FROM webhook_events WHERE event_id = ?').bind(ev.event_id).first();
        assert.equal(evRow.processed, 1);
    });

    test('duplicate delivery is ignored', async () => {
        const env = makeEnv();
        const ev = txnEvent();
        await sendEvent(env, ev);
        const r = await sendEvent(env, ev);
        assert.equal(r.body.message, 'Event already processed');
        assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM licenses').first()).n, 1);
    });

    test('annual subscription, renewal extends the same key, then cancel', async () => {
        const env = makeEnv();
        await sendEvent(env, txnEvent({ txn: 'txn_y1', sub: 'sub_1', interval: 'year', endsAt: '2027-12-12T10:00:00Z' }));
        let lic = await env.DB.prepare("SELECT * FROM licenses WHERE paddle_subscription_id = 'sub_1'").first();
        assert.equal(lic.license_type, 'annual');
        assert.equal(lic.expires_at, '2027-12-15T10:00:00.000Z');

        await sendEvent(env, txnEvent({ txn: 'txn_y2', sub: 'sub_1', interval: 'year', endsAt: '2028-12-12T10:00:00Z' }));
        const all = await env.DB.prepare("SELECT * FROM licenses WHERE paddle_subscription_id = 'sub_1'").all();
        assert.equal(all.results.length, 1, 'renewal must not mint a second key');
        assert.equal(all.results[0].expires_at, '2028-12-15T10:00:00.000Z');

        // A late, older renewal never shortens the expiry.
        await sendEvent(env, txnEvent({ txn: 'txn_y0', sub: 'sub_1', interval: 'year', endsAt: '2027-06-01T00:00:00Z' }));
        lic = await env.DB.prepare("SELECT * FROM licenses WHERE paddle_subscription_id = 'sub_1'").first();
        assert.equal(lic.expires_at, '2028-12-15T10:00:00.000Z');

        await sendEvent(env, { event_id: 'evt_cancel', event_type: 'subscription.canceled', data: { id: 'sub_1' } });
        lic = await env.DB.prepare("SELECT status FROM licenses WHERE paddle_subscription_id = 'sub_1'").first();
        assert.equal(lic.status, 'cancelled');

        await sendEvent(env, { event_id: 'evt_react', event_type: 'subscription.activated', data: { id: 'sub_1' } });
        lic = await env.DB.prepare("SELECT status FROM licenses WHERE paddle_subscription_id = 'sub_1'").first();
        assert.equal(lic.status, 'active');

        await sendEvent(env, { event_id: 'evt_pd', event_type: 'subscription.past_due', data: { id: 'sub_1' } });
        lic = await env.DB.prepare("SELECT status FROM licenses WHERE paddle_subscription_id = 'sub_1'").first();
        assert.equal(lic.status, 'past_due');
    });

    test('transaction.updated only acts on completed', async () => {
        const env = makeEnv();
        await sendEvent(env, txnEvent({ txn: 'txn_u' }));
        await env.DB.prepare("UPDATE licenses SET status = 'past_due' WHERE transaction_id = 'txn_u'").run();
        await sendEvent(env, { event_id: 'evt_u1', event_type: 'transaction.updated', data: { id: 'txn_u', status: 'billed' } });
        assert.equal((await env.DB.prepare("SELECT status FROM licenses WHERE transaction_id = 'txn_u'").first()).status, 'past_due');
        await sendEvent(env, { event_id: 'evt_u2', event_type: 'transaction.updated', data: { id: 'txn_u', status: 'completed' } });
        assert.equal((await env.DB.prepare("SELECT status FROM licenses WHERE transaction_id = 'txn_u'").first()).status, 'active');
    });

    const adj = (id, fields) => ({ event_id: `evt_${id}`, event_type: 'adjustment.updated',
        data: { id: `adj_${id}`, transaction_id: 'txn_r', customer_id: 'ctm_01buyer', ...fields } });
    const statusOf = async (env, txn = 'txn_r') =>
        (await env.DB.prepare('SELECT status FROM licenses WHERE transaction_id = ?').bind(txn).first()).status;

    test('an approved full refund revokes the license, and it stays revoked', async () => {
        const env = makeEnv();
        await sendEvent(env, txnEvent({ txn: 'txn_r' }));
        await sendEvent(env, { ...adj('pend', { action: 'refund', type: 'full', status: 'pending_approval' }), event_type: 'adjustment.created' });
        assert.equal(await statusOf(env), 'active');
        await sendEvent(env, adj('ok', { action: 'refund', type: 'full', status: 'approved' }));
        assert.equal(await statusOf(env), 'refunded');
        // Paddle can send transaction.updated (still "completed") after the refund.
        await sendEvent(env, { event_id: 'evt_after', event_type: 'transaction.updated', data: { id: 'txn_r', status: 'completed' } });
        assert.equal(await statusOf(env), 'refunded');
        const r = await call(env, 'POST', '/api/licenses/validate', { body: {
            license_key: (await env.DB.prepare("SELECT license_key FROM licenses WHERE transaction_id = 'txn_r'").first()).license_key,
            device_id: 'dev-1' } });
        assert.equal(r.body.valid, false);
        const ev = await env.DB.prepare("SELECT transaction_id FROM webhook_events WHERE event_id = 'evt_ok'").first();
        assert.equal(ev.transaction_id, 'txn_r');
    });

    test('rejected or partial refunds keep the license', async () => {
        const env = makeEnv();
        await sendEvent(env, txnEvent({ txn: 'txn_r' }));
        await sendEvent(env, adj('rej', { action: 'refund', type: 'full', status: 'rejected' }));
        await sendEvent(env, adj('part', { action: 'refund', type: 'partial', status: 'approved' }));
        await sendEvent(env, adj('cred', { action: 'credit', type: 'full', status: 'approved' }));
        assert.equal(await statusOf(env), 'active');
    });

    test('a chargeback revokes, and a reversed chargeback restores', async () => {
        const env = makeEnv();
        await sendEvent(env, txnEvent({ txn: 'txn_r' }));
        await sendEvent(env, { ...adj('cb', { action: 'chargeback', type: 'full', status: 'approved' }), event_type: 'adjustment.created' });
        assert.equal(await statusOf(env), 'refunded');
        await sendEvent(env, { ...adj('cbr', { action: 'chargeback_reverse', type: 'full', status: 'approved' }), event_type: 'adjustment.created' });
        assert.equal(await statusOf(env), 'active');
    });

    test('without PADDLE_API_KEY the license is still created, with no email', async () => {
        const env = makeEnv();
        const r = await withFetch(() => { throw new Error('must not call out'); }, () => sendEvent(env, txnEvent({ txn: 'txn_nokey' })));
        assert.equal(r.status, 200);
        const lic = await env.DB.prepare("SELECT email, status FROM licenses WHERE transaction_id = 'txn_nokey'").first();
        assert.equal(lic.email, '');
        assert.equal(lic.status, 'active');
    });

    test('a failed customer lookup returns 500, saves nothing, and the retry succeeds', async () => {
        const env = makeEnv({ PADDLE_API_KEY: 'pdl_live_apikey_x' });
        const ev = txnEvent({ txn: 'txn_retry' });
        let r = await withFetch(async () => ({ status: 503 }), () => sendEvent(env, ev));
        assert.equal(r.status, 500);
        assert.equal(await env.DB.prepare("SELECT 1 FROM licenses WHERE transaction_id = 'txn_retry'").first(), null);
        const row = await env.DB.prepare('SELECT processed, error FROM webhook_events WHERE event_id = ?').bind(ev.event_id).first();
        assert.equal(row.processed, 0);
        assert.match(row.error, /HTTP 503/);

        r = await withFetch(paddleCustomer('late@example.com'), () => sendEvent(env, ev));
        assert.equal(r.status, 200);
        const lic = await env.DB.prepare("SELECT email FROM licenses WHERE transaction_id = 'txn_retry'").first();
        assert.equal(lic.email, 'late@example.com');
    });

    test('a reprocessed purchase fills in an email that was missing', async () => {
        const env = makeEnv();
        const ev = txnEvent({ txn: 'txn_fill' });
        await sendEvent(env, ev); // no API key yet: saved with no email
        await env.DB.prepare('UPDATE webhook_events SET processed = 0 WHERE event_id = ?').bind(ev.event_id).run();
        env.PADDLE_API_KEY = 'pdl_live_apikey_x';
        await withFetch(paddleCustomer('fixed@example.com'), () => sendEvent(env, ev));
        const lic = await env.DB.prepare("SELECT email FROM licenses WHERE transaction_id = 'txn_fill'").first();
        assert.equal(lic.email, 'fixed@example.com');
    });

    test('unhandled event types are logged and accepted', async () => {
        const env = makeEnv();
        const r = await sendEvent(env, { event_id: 'evt_x', event_type: 'customer.updated', data: { id: 'ctm_1' } });
        assert.equal(r.status, 200);
    });
});

describe('Webhook IP allowlist', () => {
    const fakeFetch = (cidrs, ok = true) => async () => ({
        ok, status: ok ? 200 : 500, json: async () => ({ data: { ipv4_cidrs: cidrs } }),
    });

    test('CIDR helpers', () => {
        const list = ['34.232.58.13/32', '10.0.0.0/8'].map(parseCidr);
        assert.equal(ipInList('34.232.58.13', list), true);
        assert.equal(ipInList('10.20.30.40', list), true);
        assert.equal(ipInList('::ffff:10.1.1.1', list), true);
        assert.equal(ipInList('34.232.58.14', list), false);
        assert.equal(ipInList('2001:db8::1', list), false);
        assert.equal(parseCidr('300.1.1.1/32'), null);
    });

    test('endpoint choice', () => {
        assert.deepEqual(endpointsFor('live'), ['https://api.paddle.com/ips']);
        assert.deepEqual(endpointsFor('sandbox'), ['https://sandbox-api.paddle.com/ips']);
        assert.equal(endpointsFor('both').length, 2);
    });

    test('allowed, blocked, unavailable, and keeps the last good list', async () => {
        let fetchImpl = fakeFetch([`${PADDLE_IP}/32`]);
        const list = createAllowlist({ fetchImpl: (...a) => fetchImpl(...a), refreshMs: 0, logger: { error() {} } });
        assert.equal(await list.check(PADDLE_IP, 'live'), 'allowed');
        assert.equal(await list.check('1.2.3.4', 'live'), 'blocked');
        fetchImpl = fakeFetch([], false);
        await list.refresh('live');
        assert.equal(await list.check(PADDLE_IP, 'live'), 'allowed');

        const empty = createAllowlist({ fetchImpl: fakeFetch([], false), logger: { error() {} } });
        assert.equal(await empty.check(PADDLE_IP, 'live'), 'unavailable');
    });
});

describe('Helpers', () => {
    test('license key matches the Express server for the same seed', async () => {
        const hash = createHash('sha256').update('txn_1').digest('hex');
        assert.equal(await generateLicenseKey('txn_1'), `CLIPSO-${hash.substring(0, 16).match(/.{1,4}/g).join('-').toUpperCase()}`);
    });

    test('subscription expiry uses billing period end + grace, else one interval', () => {
        assert.equal(subscriptionExpiry({ billing_period: { ends_at: '2027-01-01T00:00:00Z' } }, { interval: 'year' }).toISOString(), '2027-01-04T00:00:00.000Z');
        const now = Date.UTC(2026, 0, 1);
        const d = subscriptionExpiry({}, { interval: 'month', frequency: 1 }, 3, now);
        assert.equal(d.toISOString(), new Date(now + 34 * 86400000).toISOString());
    });

    test('signature accepts any of several h1 values (secret rotation)', async () => {
        const ts = Math.floor(Date.now() / 1000);
        const good = createHmac('sha256', SECRET).update(`${ts}:body`).digest('hex');
        assert.equal(await verifyPaddleSignature('body', `ts=${ts};h1=00ff;h1=${good}`, SECRET), true);
        assert.equal(await verifyPaddleSignature('body', `ts=${ts};h1=${good}`, 'other'), false);
    });
});

describe('Customer lookup', () => {
    const res = (status, body = {}) => ({ ok: status < 300, status, json: async () => body });

    test('live: one call to api.paddle.com', async () => {
        const urls = [];
        const email = await fetchCustomerEmail('ctm_01abc', { apiKey: 'k', environment: 'live', fetchImpl: async url => { urls.push(url); return res(200, { data: { email: 'a@b.c' } }); } });
        assert.equal(email, 'a@b.c');
        assert.deepEqual(urls, ['https://api.paddle.com/customers/ctm_01abc']);
    });
    test('both: falls back to sandbox when live says 404', async () => {
        const urls = [];
        const email = await fetchCustomerEmail('ctm_01abc', { apiKey: 'k', environment: 'both', fetchImpl: async url => {
            urls.push(url);
            return url.startsWith('https://api.') ? res(404) : res(200, { data: { email: 's@b.c' } });
        } });
        assert.equal(email, 's@b.c');
        assert.equal(urls.length, 2);
    });
    test('throws on errors, a missing email, or a malformed id', async () => {
        await assert.rejects(fetchCustomerEmail('ctm_01abc', { apiKey: 'k', fetchImpl: async () => res(401) }), /HTTP 401/);
        await assert.rejects(fetchCustomerEmail('ctm_01abc', { apiKey: 'k', fetchImpl: async () => res(200, { data: {} }) }), /no email/);
        await assert.rejects(fetchCustomerEmail('../ips', { apiKey: 'k', fetchImpl: async () => res(200) }), /Invalid customer id/);
    });
});

describe('License email', () => {
    test('skipped when not configured', async () => {
        assert.equal(await sendLicenseEmail({}, { email: 'a@b.c', licenseKey: 'K', licenseType: 'lifetime', transactionId: 't' }, () => { throw new Error('no'); }), false);
    });
    test('sends via Resend with an idempotency key', async () => {
        let seen;
        const ok = await sendLicenseEmail(
            { RESEND_API_KEY: 're_x', LICENSE_EMAIL_FROM: 'Clipso <licenses@clipso.app>' },
            { email: 'a@b.c', licenseKey: 'CLIPSO-1', licenseType: 'annual', transactionId: 'txn_9' },
            async (url, init) => { seen = { url, init }; return { ok: true, status: 200, text: async () => '' }; },
        );
        assert.equal(ok, true);
        assert.equal(seen.url, 'https://api.resend.com/emails');
        assert.equal(seen.init.headers['Idempotency-Key'], 'license-txn_9');
        const body = JSON.parse(seen.init.body);
        assert.deepEqual(body.to, ['a@b.c']);
        assert.match(body.text, /CLIPSO-1/);
    });
    test('a purchase looks up the buyer, then emails the key after the license is saved', async () => {
        const sent = [];
        const env = makeEnv({ PADDLE_API_KEY: 'pdl_live_apikey_x', RESEND_API_KEY: 're_x', LICENSE_EMAIL_FROM: 'Clipso <licenses@clipso.app>' });
        const lookup = paddleCustomer('buyer@example.com');
        await withFetch(async (url, init) => {
            if (url === 'https://api.resend.com/emails') { sent.push(JSON.parse(init.body)); return { status: 200 }; }
            return lookup(url);
        }, async () => {
            const pending = [];
            const ev = txnEvent({ txn: 'txn_mail' });
            const raw = JSON.stringify(ev);
            await worker.fetch(new Request('https://api.clipso.app/webhook/paddle', {
                method: 'POST', body: raw, headers: { 'Paddle-Signature': sign(raw) },
            }), env, { waitUntil: p => pending.push(p) });
            await Promise.all(pending);
        });
        assert.equal(sent.length, 1);
        assert.deepEqual(sent[0].to, ['buyer@example.com']);
        const lic = await env.DB.prepare("SELECT license_key FROM licenses WHERE transaction_id = 'txn_mail'").first();
        assert.match(sent[0].text, new RegExp(lic.license_key));
    });
});
