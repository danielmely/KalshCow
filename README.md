# KalshCow

Kalshi strategy explorer: pick a category, enter a bet, sort strategies by win rate or payout, and see live Kalshi markets that match each strategy's price band.

- `server.js` – Express server; proxies Kalshi's public API (no key) and caches for 15s
- `public/index.html` – the web app
- `ios/KalshCowLive.swift` – live-odds layer for the iOS app

Run locally: `npm install && npm start`. Deploys on Railway with no extra config.

Win-needed figures are break-even rates from price, not backtests. Not financial advice.
