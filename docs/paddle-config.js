// Paddle live settings for clipso.app, shared by index.html and checkout.html.
// All three values must come from the same Paddle account: the one whose
// notification destination, webhook secret and API key the license server uses.
window.CLIPSO_PADDLE = {
    // Client-side token (public by design; it only opens checkouts).
    token: 'live_fc98babc1d8bb9e39a3482fd2bc',
    lifetimePriceId: 'pri_01kfqf26bqncwbr7nvrg445esy', // Lifetime, one-time $29.99
    annualPriceId: 'pri_01kfqf40kc2jn9cgx9a6naenk7',   // Annual, $7.99/year

    // Price IDs that older app builds put in checkout.html?price_id=...
    // They are mapped to the current prices so those buttons keep working.
    legacyPriceIds: {
        'pri_01kfqf26bqncwbr7nvrg445esy': 'lifetime',
        'pri_01kfqf40kc2jn9cgx9a6naenk7': 'annual'
    }
};
