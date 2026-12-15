// Paddle Billing helpers for the Worker: webhook signature check and the
// webhook source-IP allowlist. Web Crypto only, no Node APIs.

// ---------------------------------------------------------------------------
// Signature
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();

function hexToBytes(hex) {
    if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(hex)) return null;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
}

export function bytesToHex(bytes) {
    return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Constant-time comparison of two byte arrays. */
export function timingSafeEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

export function parseSignatureHeader(header) {
    const out = {};
    for (const part of String(header || '').split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        const key = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        if (key === 'ts') out.ts = value;
        if (key === 'h1') (out.h1 ||= []).push(value);
    }
    return out;
}

/**
 * Verify a Paddle Billing webhook. Paddle signs `${ts}:${rawBody}` with
 * HMAC-SHA256 using the notification destination's secret and sends
 * `Paddle-Signature: ts=...;h1=...`. During a secret rotation it can send more
 * than one h1, so any match passes.
 *
 * @param {string} rawBody  the exact request body text
 * @param {string} header   Paddle-Signature header value
 * @param {string} secret   PADDLE_WEBHOOK_SECRET
 * @param {number} [nowSeconds]
 * @param {number} [toleranceSeconds]  replay window, default 300
 */
export async function verifyPaddleSignature(rawBody, header, secret, nowSeconds = Date.now() / 1000, toleranceSeconds = 300) {
    if (!secret || !header || typeof rawBody !== 'string') return false;
    const { ts, h1 } = parseSignatureHeader(header);
    if (!ts || !h1?.length) return false;

    const age = Math.abs(nowSeconds - Number(ts));
    if (!Number.isFinite(age) || age > toleranceSeconds) return false;

    const key = await crypto.subtle.importKey(
        'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
    );
    const expected = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${ts}:${rawBody}`)));
    return h1.some(sig => timingSafeEqual(hexToBytes(sig), expected));
}

// ---------------------------------------------------------------------------
// Webhook source-IP allowlist
// ---------------------------------------------------------------------------
// Paddle publishes the addresses it sends webhooks from at GET /ips
// ({ data: { ipv4_cidrs: [...] } }). Live and sandbox differ. The list can
// change, so it is fetched at runtime, never hard-coded.
// Docs: https://developer.paddle.com/api-reference/ip-addresses/get-ip-addresses

export const IP_ENDPOINTS = {
    live: 'https://api.paddle.com/ips',
    sandbox: 'https://sandbox-api.paddle.com/ips',
};

export function endpointsFor(environment) {
    const env = String(environment || 'live').toLowerCase();
    if (env === 'both') return [IP_ENDPOINTS.live, IP_ENDPOINTS.sandbox];
    if (env === 'sandbox') return [IP_ENDPOINTS.sandbox];
    return [IP_ENDPOINTS.live];
}

function ipv4ToInt(ip) {
    const parts = String(ip).split('.');
    if (parts.length !== 4) return null;
    let n = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const v = Number(p);
        if (v > 255) return null;
        n = n * 256 + v;
    }
    return n >>> 0;
}

export function parseCidr(cidr) {
    const [ip, bitsRaw] = String(cidr).trim().split('/');
    const base = ipv4ToInt(ip);
    const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
    if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
    return { network: (base & mask) >>> 0, mask };
}

export function ipInList(ip, parsedCidrs) {
    const s = String(ip || '').trim();
    const n = ipv4ToInt(s.startsWith('::ffff:') ? s.slice(7) : s);
    if (n === null) return false;
    return parsedCidrs.some(c => ((n & c.mask) >>> 0) === c.network);
}

/**
 * Per-isolate cache of Paddle's webhook IPs. Keeps the last good list if a
 * refresh fails; only an empty list blocks webhooks.
 */
export function createAllowlist({ fetchImpl = (...a) => fetch(...a), refreshMs = 6 * 60 * 60 * 1000, logger = console } = {}) {
    let cidrs = [];
    let loadedAt = 0;
    let loadedFor = '';
    let inflight = null;

    async function fetchOne(url) {
        const res = await fetchImpl(url, {
            headers: { Accept: 'application/json' },
            cf: { cacheTtl: 3600, cacheEverything: true },
        });
        if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
        const body = await res.json();
        const list = body?.data?.ipv4_cidrs;
        if (!Array.isArray(list) || list.length === 0) throw new Error(`GET ${url} returned no ipv4_cidrs`);
        return list;
    }

    async function refresh(environment) {
        if (inflight) return inflight;
        inflight = (async () => {
            try {
                const lists = await Promise.all(endpointsFor(environment).map(fetchOne));
                const parsed = [...new Set(lists.flat())].map(parseCidr).filter(Boolean);
                if (parsed.length === 0) throw new Error('no valid CIDRs in Paddle /ips response');
                cidrs = parsed;
                loadedAt = Date.now();
                loadedFor = String(environment || 'live');
            } catch (err) {
                logger.error(`Could not refresh Paddle IP allowlist: ${err.message}`);
            } finally {
                inflight = null;
            }
        })();
        return inflight;
    }

    /**
     * @returns {Promise<'allowed'|'blocked'|'unavailable'>}
     */
    async function check(ip, environment) {
        const env = String(environment || 'live');
        if (cidrs.length === 0 || loadedFor !== env) {
            await refresh(env);
        } else if (Date.now() - loadedAt > refreshMs) {
            refresh(env); // background; keep serving the current list
        }
        if (cidrs.length === 0 || loadedFor !== env) return 'unavailable';
        return ipInList(ip, cidrs) ? 'allowed' : 'blocked';
    }

    return { check, refresh, _state: () => ({ cidrs, loadedAt, loadedFor }) };
}

// ---------------------------------------------------------------------------
// Customer lookup
// ---------------------------------------------------------------------------
// Webhook payloads carry customer_id, not the customer's email, so the email
// comes from GET /customers/{id}. Needs an API key with customer.read.
// Docs: https://developer.paddle.com/api-reference/customers/get-customer

export const API_BASES = {
    live: 'https://api.paddle.com',
    sandbox: 'https://sandbox-api.paddle.com',
};

export function apiBasesFor(environment) {
    const env = String(environment || 'live').toLowerCase();
    if (env === 'both') return [API_BASES.live, API_BASES.sandbox];
    if (env === 'sandbox') return [API_BASES.sandbox];
    return [API_BASES.live];
}

/**
 * Email address of a Paddle customer. Throws on any failure so the webhook
 * returns 5xx and Paddle retries. With PADDLE_ENVIRONMENT "both", a customer
 * missing from live is looked up in sandbox.
 */
export async function fetchCustomerEmail(customerId, { apiKey, environment, fetchImpl = (...a) => fetch(...a) }) {
    if (!/^ctm_[a-z\d]+$/.test(String(customerId))) throw new Error(`Invalid customer id: ${customerId}`);
    const bases = apiBasesFor(environment);
    for (const [i, base] of bases.entries()) {
        const res = await fetchImpl(`${base}/customers/${customerId}`, {
            headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        });
        if (res.status === 404 && i < bases.length - 1) continue;
        if (!res.ok) throw new Error(`GET /customers/${customerId} -> HTTP ${res.status}`);
        const email = (await res.json())?.data?.email;
        if (!email) throw new Error(`Customer ${customerId} has no email`);
        return email;
    }
}

export function allowlistEnabled(flag) {
    const f = String(flag ?? 'on').toLowerCase();
    return !(f === 'off' || f === 'false' || f === '0');
}
