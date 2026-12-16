# Clipso license server (Cloudflare Workers + D1)

This replaces `backend/` (Express + PostgreSQL, never deployed). The API the
macOS app calls is unchanged, so `LicenseManager.swift` needs no edits as long
as `https://api.clipso.app` points here.

| Route | What it does |
|---|---|
| `POST /api/licenses/activate` | Activate a Mac on a key (device limit enforced atomically) |
| `POST /api/licenses/validate` | 7-day revalidation from the app |
| `POST /api/licenses/deactivate` | Free a device slot |
| `GET /api/licenses/:key` | Admin: license + devices (`Authorization: Bearer $ADMIN_TOKEN`) |
| `POST /api/admin/licenses` | Admin: issue a key by hand (`{"email": "...", "license_type": "lifetime"}`) |
| `POST /webhook/paddle` | Paddle Billing notifications (IP allowlist + signature + idempotency) |
| `GET /health`, `GET /health/ready` | Liveness, and a D1 check |

Paddle events handled: `transaction.completed` (new key, or renewal extends the
existing key), `transaction.updated` (completed only), `subscription.activated`,
`subscription.canceled`, `subscription.past_due`, `adjustment.created` and
`adjustment.updated` (an approved full refund or a chargeback revokes the key;
a reversed chargeback restores it; partial refunds and credits keep it).

## One-time setup

Run from this folder on your Mac. `npx wrangler login` opens the browser for
the Cloudflare account that should own the Worker.

```bash
cd license-worker
npm ci
npx wrangler login

# 1. Database. Copy the database_id it prints into wrangler.toml.
npx wrangler d1 create clipso-licenses
npm run migrate:remote

# 2. Secrets
npx wrangler secret put PADDLE_WEBHOOK_SECRET   # Paddle > Developer tools > Notifications > your destination
npx wrangler secret put PADDLE_API_KEY          # Paddle > Developer tools > Authentication, customer.read only
npx wrangler secret put ADMIN_TOKEN             # e.g. the output of: openssl rand -hex 32

# 3. Deploy
npm run deploy
curl https://clipso-license.<your-subdomain>.workers.dev/health/ready
```

`wrangler secret put` before the first deploy creates the Worker with only the
secret; that's fine, `npm run deploy` uploads the code.

## Custom domain: api.clipso.app

A Worker can only serve `api.clipso.app` when **clipso.app is a zone in the
same Cloudflare account** (free plan is fine). Today clipso.app's DNS is at
Namecheap, so:

1. Cloudflare dashboard > Add a domain > `clipso.app` (Free). Cloudflare copies
   the existing DNS records. Check that the GitHub Pages records for
   `clipso.app` and `www` came across, and set them to **DNS only** (grey cloud)
   so GitHub keeps issuing the site's certificate.
2. Namecheap > Domain List > clipso.app > Nameservers > Custom DNS: enter the
   two nameservers Cloudflare shows. Renew the domain first if it is close to
   expiry.
3. When the zone shows Active, uncomment the `routes` block in `wrangler.toml`
   and run `npm run deploy`. Wrangler creates the DNS record and certificate.
4. `curl https://api.clipso.app/health/ready`

## Paddle

Paddle > Developer tools > Notifications > New destination (or edit the
existing one; don't recreate it, that rotates the secret):

- URL: `https://api.clipso.app/webhook/paddle`
- Events: `transaction.completed`, `transaction.updated`,
  `subscription.activated`, `subscription.canceled`, `subscription.past_due`,
  `adjustment.created`, `adjustment.updated`
- Put its secret in `PADDLE_WEBHOOK_SECRET`, then use "Send test event".
  `npx wrangler tail` shows `Received Paddle webhook: ...`.

The IP allowlist fetches Paddle's addresses from `https://api.paddle.com/ips`
at runtime (`PADDLE_ENVIRONMENT = "sandbox"` uses the sandbox list,
`"both"` accepts either).

## License emails

The checkout page tells buyers to check their email for the key. Paddle's
webhooks carry only `customer_id`, so the Worker reads the buyer's email from
`GET /customers/{id}` with `PADDLE_API_KEY` (a key with only `customer.read`,
from the same account as the webhook). Without that key, licenses are saved
with no email and nothing is sent. If the lookup fails, the webhook returns 500
and Paddle retries it.

Sending also needs:

```bash
npx wrangler secret put RESEND_API_KEY
# and in wrangler.toml [vars]: LICENSE_EMAIL_FROM = "Clipso <licenses@clipso.app>"
```

The sending domain must be verified in Resend (it gives you DNS records to add).
Sends use the Paddle transaction id as an idempotency key, so webhook retries
don't email twice.

## Handy commands

```bash
npx wrangler tail                                   # live logs
npx wrangler d1 execute clipso-licenses --remote --command "SELECT license_key, email, status FROM licenses ORDER BY id DESC LIMIT 10"
curl -X POST https://api.clipso.app/api/admin/licenses \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"email":"friend@example.com"}'
```

## Development

```bash
cp .dev.vars.example .dev.vars
npm run migrate:local
npm run dev        # http://localhost:8787
npm test           # node:test against the real schema on SQLite
```
