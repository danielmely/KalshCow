# KalshCow

Enter your money and the time left on a bet. KalshCow gives ONE strategy: which side to buy, at what price range, how much of your money to put in, and when to cash out.

- `history.js` reads Kalshi's public settled-market history (hourly prices for the last 72h of each market).
- `strategy.js` tries every side / price band / cash-out rule, charges Kalshi's fee and 1c slippage, picks on the older 70% of markets, confirms on the newest 30%, and sizes at a quarter of Kelly (cap 10%).
- `server.js` serves `/api/strategy?money=&hours=&cat=` and `/api/status`, lists live Kalshi bets that fit, and checks Bitcoin bets against Coinbase.
- `public/index.html` is the one-screen mobile UI.

Run: `npm install && npm start`. Optional `DATA_DIR` keeps the history cache between restarts.

## Scope: crypto only (for now)
History, live markets and strategy all use only Kalshi's Crypto category (hourly, daily and weekly series). Significance uses event-clustered standard errors, since strikes in the same event resolve together. Old multi-category caches are ignored (cache v2).
