// Paddle live settings for clipso.app, shared by index.html and checkout.html.
// All three values must come from the same Paddle account: the one whose
// notification destination, webhook secret and API key the license server uses.
window.CLIPSO_PADDLE = {
    // Client-side token (public by design; it only opens checkouts).
    token: 'live_aa35ebdd803252fcf6404ba862b', // Clipso account, "clipso.app website"
    lifetimePriceId: 'pri_01ma10nx386151jhfpkawewq7j', // Lifetime, one-time $29.99
    annualPriceId: 'pri_01ma10nx5we9gxmx4n1pcq14dd',   // Annual, $7.99/year, no trial

    // Price IDs from the old "Clipboard Manager" Paddle account that app
    // v1.0.3 and earlier put in checkout.html?price_id=...
    // They are mapped to the current prices so those buttons keep working.
    legacyPriceIds: {
        'pri_01kfqf26bqncwbr7nvrg445esy': 'lifetime',
        'pri_01kfqf40kc2jn9cgx9a6naenk7': 'annual'
    }
};
