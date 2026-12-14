// Clipso 3-tier pricing page.
//
// - Prices: Paddle.PricePreview(), country detected by Paddle from the
//   visitor's IP. This site is static (GitHub Pages), so there are no request
//   headers to read a country from, and no country code is ever passed.
// - Subscribe: Paddle.Checkout.open() as a one-page overlay for the exact
//   price ID on screen, redirecting to /welcome/ on success.
// - Shows only Paddle's formattedTotals. No price math, no re-formatting.

import { getTiers } from './tiers.js';

const ENVIRONMENTS = ['sandbox', 'production'];
const TOKEN_PREFIX = { sandbox: 'test_', production: 'live_' };

const els = {
  status: document.getElementById('pricing-status'),
  grid: document.getElementById('tier-grid'),
  toggle: document.getElementById('billing-toggle'),
  envBadge: document.getElementById('env-badge'),
};

/** Shows a loud error on the page and stops everything after it. */
function fail(message) {
  els.status.hidden = false;
  els.status.className = 'pricing-status pricing-status--error';
  els.status.textContent = message;
  els.grid.hidden = true;
  els.toggle.hidden = true;
  throw new Error(message);
}

async function loadConfig() {
  let mod;
  try {
    mod = await import('./paddle-config.js');
  } catch {
    fail('Pricing is not configured: docs/pricing/paddle-config.js is missing. '
      + 'Run `node scripts/build-pricing-config.mjs` with your .env filled in.');
  }
  const config = mod.PADDLE_CONFIG;
  if (!config || !ENVIRONMENTS.includes(config.environment)) {
    fail('Pricing is not configured: the Paddle environment is unset or invalid. '
      + 'Set PADDLE_ENVIRONMENT and rebuild paddle-config.js.');
  }
  if (!config.clientToken || !config.clientToken.startsWith(TOKEN_PREFIX[config.environment])) {
    fail(`Pricing is not configured: the client token does not match the ${config.environment} environment.`);
  }
  return config;
}

/**
 * Email of the signed-in customer, if any, for checkout prefill.
 * clipso.app has no customer sign-in today, so this returns null.
 * If sign-in is added, return the signed-in user's email here.
 * @returns {string | null}
 */
function getSignedInEmail() {
  return null;
}

function initPaddle(config) {
  if (typeof window.Paddle === 'undefined') {
    fail('Could not load Paddle.js. Check your connection or content blockers and reload.');
  }
  if (config.environment === 'sandbox') {
    window.Paddle.Environment.set('sandbox');
  }
  window.Paddle.Initialize({ token: config.clientToken });
}

/** Returns a map of price ID -> Paddle's formatted total for that price. */
async function fetchFormattedTotals(tiers) {
  const items = tiers.flatMap((t) => [t.priceId.month, t.priceId.year])
    .map((priceId) => ({ priceId, quantity: 1 }));
  // No address/customerIpAddress: Paddle detects the location from the IP.
  const result = await window.Paddle.PricePreview({ items });
  const totals = {};
  for (const line of result.data.details.lineItems) {
    totals[line.price.id] = line.formattedTotals.total;
  }
  return totals;
}

function openCheckout(priceId) {
  const email = getSignedInEmail();
  window.Paddle.Checkout.open({
    items: [{ priceId, quantity: 1 }],
    ...(email ? { customer: { email } } : {}),
    settings: {
      displayMode: 'overlay',
      variant: 'one-page',
      successUrl: new URL('/welcome/', window.location.origin).href,
    },
  });
}

function renderTiers(tiers, totals, cycle) {
  els.grid.replaceChildren(...tiers.map((tier) => {
    const priceId = tier.priceId[cycle];
    const card = document.createElement('article');
    card.className = 'tier' + (tier.highlighted ? ' tier--highlighted' : '');

    const name = document.createElement('h2');
    name.className = 'tier__name';
    name.textContent = tier.name;

    const desc = document.createElement('p');
    desc.className = 'tier__desc';
    desc.textContent = tier.description;

    const price = document.createElement('p');
    price.className = 'tier__price';
    const amount = document.createElement('span');
    amount.className = 'tier__amount';
    amount.textContent = totals[priceId] ?? 'Unavailable';
    const per = document.createElement('span');
    per.className = 'tier__per';
    per.textContent = cycle === 'month' ? ' / month' : ' / year';
    price.append(amount, per);

    const list = document.createElement('ul');
    list.className = 'tier__features';
    for (const f of tier.features) {
      const li = document.createElement('li');
      li.textContent = f;
      list.append(li);
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tier__cta';
    button.textContent = 'Subscribe';
    button.disabled = !totals[priceId];
    button.addEventListener('click', () => openCheckout(priceId));

    card.append(name, desc, price, list, button);
    return card;
  }));
}

async function main() {
  const config = await loadConfig();
  if (config.environment === 'sandbox') els.envBadge.hidden = false;

  initPaddle(config);
  const tiers = getTiers(config.prices);

  let totals;
  try {
    totals = await fetchFormattedTotals(tiers);
  } catch (err) {
    console.error(err);
    fail('Could not load prices from Paddle. Please reload the page.');
  }

  let cycle = 'month';
  const buttons = els.toggle.querySelectorAll('button[data-cycle]');
  const setCycle = (next) => {
    cycle = next;
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.cycle === cycle));
    renderTiers(tiers, totals, cycle);
  };
  for (const b of buttons) b.addEventListener('click', () => setCycle(b.dataset.cycle));

  els.status.hidden = true;
  els.toggle.hidden = false;
  els.grid.hidden = false;
  setCycle(cycle);
}

main();
