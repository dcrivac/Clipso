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
| `POST /api/admin/licenses/:key/email` | Admin: send the license email again, optionally to `{"email": "..."}` |
| `POST /webhook/paddle` | Paddle Billing notifications (IP allowlist + signature + idempotency) |
| `GET /health`, `GET /health/ready` | Liveness, and a D1 check |
| Cron, hourly at :17 | Retries license emails that failed to send |

Paddle events handled: `transaction.completed` (new key, or renewal extends the
existing key), `transaction.updated` (completed only), `subscription.activated`,
`subscription.canceled`, `subscription.past_due`, and `adjustment.created` /
`adjustment.updated`:

- An approved **full refund** (or one refunding every line item in full) sets the license to `refunded`; a **chargeback**
  sets it to `chargeback`. Either makes `/validate` return `valid: false`, and
  the app turns Pro off at its next revalidation (within 7 days).
- A `chargeback_reverse` puts a `chargeback` license back to `active`.
- Refunds waiting for approval, rejected refunds, partial refunds and credits
  change nothing.
- Refunding a subscription renewal revokes that subscription's license.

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

Each license records its email in `email_status`: `pending` until it is sent,
then `sent`, or `failed` after 10 attempts or an address Resend rejects. The
webhook sends straight away; if that fails, the hourly cron retries it (it also
looks up the email for a license saved without one, once `PADDLE_API_KEY` is
set). Missing Resend settings and Resend 401/403 (bad key, unverified
domain) don't use up attempts, and refunded licenses aren't retried. Licenses from before
migration 0002, and manual ones, have no status and are never sent
automatically.

```bash
# Licenses whose email hasn't gone out
npx wrangler d1 execute clipso-licenses --remote --command "SELECT license_key, email, email_status, email_attempts, email_error FROM licenses WHERE email_status <> 'sent'"
# Send one again (optionally to a corrected address)
curl -X POST https://api.clipso.app/api/admin/licenses/CLIPSO-XXXX-XXXX-XXXX-XXXX/email \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"email":"buyer@example.com"}'
```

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
npx wrangler dev --test-scheduled   # then: curl "http://localhost:8787/cdn-cgi/local/scheduled"
npm test           # node:test against the real schema on SQLite
```
