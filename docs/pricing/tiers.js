// Edit the pricing tiers here: names, descriptions and feature lists.
// Price IDs come from docs/pricing/paddle-config.js, which
// scripts/build-pricing-config.mjs generates from your .env.
// Prices themselves are never written here: the page shows exactly what
// Paddle returns for each price ID.
//
// PLACEHOLDER COPY: Starter, Pro and Advanced are sandbox-only tiers for now.
// The features below are examples, not promises about the shipped app;
// rewrite them before any of this goes live.

/**
 * @typedef {'month' | 'year'} BillingCycle
 *
 * @typedef {Object} Tier
 * @property {'Starter' | 'Pro' | 'Advanced'} name
 * @property {string} description
 * @property {string[]} features
 * @property {{ month: string, year: string }} priceId
 * @property {boolean} [highlighted]  Shows the tier as the recommended one.
 */

/**
 * @param {{ starter: {month: string, year: string}, pro: {month: string, year: string}, advanced: {month: string, year: string} }} prices
 * @returns {Tier[]}
 */
export function getTiers(prices) {
  return [
    {
      name: 'Starter',
      description: 'Everything you need to keep your clipboard history.',
      features: [
        'Unlimited clipboard history',
        'Keyword search',
        'Global shortcut (Cmd+Shift+V)',
        '1 Mac',
      ],
      priceId: prices.starter,
    },
    {
      name: 'Pro',
      description: 'On-device AI that finds what you copied by meaning.',
      features: [
        'Everything in Starter',
        'Semantic search',
        'OCR for copied images',
        'Automatic project tags',
        'Up to 3 Macs',
      ],
      priceId: prices.pro,
      highlighted: true,
    },
    {
      name: 'Advanced',
      description: 'For heavy users who live in their clipboard.',
      features: [
        'Everything in Pro',
        'Priority support',
        'Early access to new features',
        'Up to 5 Macs',
      ],
      priceId: prices.advanced,
    },
  ];
}
