/**
 * Tests for the Paddle webhook IP allowlist (no network, no DB).
 */

const express = require('express');
const request = require('supertest');
const { createAllowlist, ipInList, parseCidr, normalizeIp, endpointsFor, IP_ENDPOINTS } = require('./paddle-ips');

const quietLogger = { log() {}, error() {} };

function fakeFetch(map) {
    const calls = [];
    const impl = async (url) => {
        calls.push(url);
        const entry = map[url];
        if (entry instanceof Error) throw entry;
        if (!entry) return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => ({ data: { ipv4_cidrs: entry } }) };
    };
    impl.calls = calls;
    return impl;
}

function appWith(allowlist) {
    const app = express();
    app.set('trust proxy', 1);
    app.post('/hook', allowlist.middleware, (req, res) => res.json({ ok: true }));
    return app;
}

describe('CIDR helpers', () => {
    const cidrs = ['34.194.127.46/32', '10.0.0.0/8'].map(parseCidr);

    it('matches exact /32 and wider ranges', () => {
        expect(ipInList('34.194.127.46', cidrs)).toBe(true);
        expect(ipInList('10.20.30.40', cidrs)).toBe(true);
        expect(ipInList('34.194.127.47', cidrs)).toBe(false);
    });

    it('handles IPv4-mapped IPv6 and rejects junk', () => {
        expect(normalizeIp('::ffff:34.194.127.46')).toBe('34.194.127.46');
        expect(ipInList('::ffff:34.194.127.46', cidrs)).toBe(true);
        expect(ipInList('2001:db8::1', cidrs)).toBe(false);
        expect(ipInList('', cidrs)).toBe(false);
        expect(parseCidr('not-an-ip/32')).toBeNull();
        expect(parseCidr('1.2.3.4/33')).toBeNull();
    });

    it('picks the right endpoint per environment', () => {
        expect(endpointsFor(undefined)).toEqual([IP_ENDPOINTS.live]);
        expect(endpointsFor('sandbox')).toEqual([IP_ENDPOINTS.sandbox]);
        expect(endpointsFor('both')).toEqual([IP_ENDPOINTS.live, IP_ENDPOINTS.sandbox]);
        expect(IP_ENDPOINTS.live).toBe('https://api.paddle.com/ips');
    });
});

describe('Allowlist middleware', () => {
    const saved = process.env.PADDLE_WEBHOOK_IP_ALLOWLIST;
    beforeEach(() => { process.env.PADDLE_WEBHOOK_IP_ALLOWLIST = 'on'; });
    afterAll(() => {
        if (saved === undefined) delete process.env.PADDLE_WEBHOOK_IP_ALLOWLIST;
        else process.env.PADDLE_WEBHOOK_IP_ALLOWLIST = saved;
    });

    it('lets Paddle IPs through and rejects others with 403', async () => {
        const fetchImpl = fakeFetch({ [IP_ENDPOINTS.live]: ['34.194.127.46/32'] });
        const app = appWith(createAllowlist({ environment: 'live', fetchImpl, logger: quietLogger }));

        await request(app).post('/hook').set('X-Forwarded-For', '34.194.127.46').expect(200);
        await request(app).post('/hook').set('X-Forwarded-For', '203.0.113.9').expect(403);
        expect(fetchImpl.calls).toEqual([IP_ENDPOINTS.live]); // fetched once, then cached
    });

    it('answers 503 (so Paddle retries) when the list cannot be loaded', async () => {
        const fetchImpl = fakeFetch({ [IP_ENDPOINTS.live]: new Error('network down') });
        const app = appWith(createAllowlist({ environment: 'live', fetchImpl, logger: quietLogger }));
        await request(app).post('/hook').set('X-Forwarded-For', '34.194.127.46').expect(503);
    });

    it('keeps the last good list when a refresh fails', async () => {
        let fail = false;
        const fetchImpl = async () => {
            if (fail) throw new Error('down');
            return { ok: true, status: 200, json: async () => ({ data: { ipv4_cidrs: ['34.194.127.46/32'] } }) };
        };
        const allowlist = createAllowlist({ environment: 'live', fetchImpl, logger: quietLogger });
        await allowlist.refresh();
        fail = true;
        await allowlist.refresh();
        expect(allowlist.cidrs).toEqual(['34.194.127.46/32']);
        await request(appWith(allowlist)).post('/hook').set('X-Forwarded-For', '34.194.127.46').expect(200);
    });

    it('does nothing when switched off', async () => {
        process.env.PADDLE_WEBHOOK_IP_ALLOWLIST = 'off';
        const fetchImpl = fakeFetch({});
        const app = appWith(createAllowlist({ environment: 'live', fetchImpl, logger: quietLogger }));
        await request(app).post('/hook').set('X-Forwarded-For', '203.0.113.9').expect(200);
        expect(fetchImpl.calls).toEqual([]);
    });
});
