/**
 * Paddle webhook source-IP allowlist.
 *
 * Paddle publishes the addresses it sends webhooks from at GET /ips
 * (response: { data: { ipv4_cidrs: ["1.2.3.4/32", ...] } }). Live and sandbox
 * use different addresses and different endpoints. The list can change, so we
 * fetch it at runtime and refresh it periodically instead of hard-coding it.
 *
 * Docs: https://developer.paddle.com/api-reference/ip-addresses/get-ip-addresses
 *
 * Config (env):
 *   PADDLE_ENVIRONMENT            live (default) | sandbox | both
 *   PADDLE_WEBHOOK_IP_ALLOWLIST   on | off. Defaults to on when NODE_ENV=production.
 *   PADDLE_IPS_REFRESH_MINUTES    refresh interval, default 360 (6 h).
 */

const IP_ENDPOINTS = {
    live: 'https://api.paddle.com/ips',
    sandbox: 'https://sandbox-api.paddle.com/ips',
};

function endpointsFor(environment) {
    const env = (environment || 'live').toLowerCase();
    if (env === 'both') return [IP_ENDPOINTS.live, IP_ENDPOINTS.sandbox];
    if (env === 'sandbox') return [IP_ENDPOINTS.sandbox];
    return [IP_ENDPOINTS.live];
}

function isEnabled() {
    const flag = (process.env.PADDLE_WEBHOOK_IP_ALLOWLIST || '').toLowerCase();
    if (flag === 'on' || flag === 'true' || flag === '1') return true;
    if (flag === 'off' || flag === 'false' || flag === '0') return false;
    return process.env.NODE_ENV === 'production';
}

// ---------------------------------------------------------------------------
// IPv4 CIDR matching
// ---------------------------------------------------------------------------

function ipv4ToInt(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    let n = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const v = Number(p);
        if (v > 255) return null;
        n = (n * 256) + v;
    }
    return n >>> 0;
}

function parseCidr(cidr) {
    const [ip, bitsRaw] = String(cidr).trim().split('/');
    const base = ipv4ToInt(ip);
    const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
    if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
    return { network: (base & mask) >>> 0, mask };
}

/** Strip an IPv4-mapped IPv6 prefix (::ffff:1.2.3.4) so Node's req.ip matches. */
function normalizeIp(ip) {
    if (!ip) return '';
    const s = String(ip).trim();
    return s.startsWith('::ffff:') ? s.slice(7) : s;
}

function ipInList(ip, parsedCidrs) {
    const n = ipv4ToInt(normalizeIp(ip));
    if (n === null) return false;
    return parsedCidrs.some(c => ((n & c.mask) >>> 0) === c.network);
}

// ---------------------------------------------------------------------------
// Fetch + cache
// ---------------------------------------------------------------------------

function createAllowlist({
    environment = process.env.PADDLE_ENVIRONMENT,
    refreshMinutes = Number(process.env.PADDLE_IPS_REFRESH_MINUTES || 360),
    fetchImpl = (...args) => fetch(...args),
    logger = console,
} = {}) {
    let cidrs = [];        // parsed
    let raw = [];          // as returned, for logging
    let loadedAt = 0;
    let inflight = null;

    async function fetchOne(url) {
        const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
        const body = await res.json();
        const list = body?.data?.ipv4_cidrs;
        if (!Array.isArray(list) || list.length === 0) {
            throw new Error(`GET ${url} returned no ipv4_cidrs`);
        }
        return list;
    }

    async function refresh() {
        if (inflight) return inflight;
        inflight = (async () => {
            try {
                const lists = await Promise.all(endpointsFor(environment).map(fetchOne));
                const merged = [...new Set(lists.flat())];
                const parsed = merged.map(parseCidr).filter(Boolean);
                if (parsed.length === 0) throw new Error('no valid CIDRs in Paddle /ips response');
                cidrs = parsed;
                raw = merged;
                loadedAt = Date.now();
                logger.log(`Paddle webhook IP allowlist loaded: ${raw.join(', ')}`);
            } catch (err) {
                // Keep the last good list; only an empty cache blocks webhooks.
                logger.error(`Could not refresh Paddle IP allowlist: ${err.message}`);
            } finally {
                inflight = null;
            }
        })();
        return inflight;
    }

    function isStale() {
        return Date.now() - loadedAt > refreshMinutes * 60 * 1000;
    }

    /**
     * Express middleware. Rejects requests whose source IP is not one of
     * Paddle's. Responds 503 (so Paddle retries) if the list has never loaded.
     */
    function middleware(req, res, next) {
        if (!isEnabled()) return next();

        const check = () => {
            if (cidrs.length === 0) {
                logger.error('Paddle IP allowlist is empty — rejecting webhook with 503 so Paddle retries');
                return res.status(503).json({ error: 'Webhook IP allowlist unavailable' });
            }
            if (!ipInList(req.ip, cidrs)) {
                logger.error(`Rejected webhook from non-Paddle IP ${req.ip}`);
                return res.status(403).json({ error: 'Forbidden' });
            }
            return next();
        };

        if (cidrs.length === 0) {
            return refresh().then(check, check);
        }
        if (isStale()) refresh(); // refresh in the background, use current list now
        return check();
    }

    return {
        middleware,
        refresh,
        get cidrs() { return raw.slice(); },
    };
}

module.exports = { createAllowlist, ipInList, parseCidr, normalizeIp, endpointsFor, isEnabled, IP_ENDPOINTS };
