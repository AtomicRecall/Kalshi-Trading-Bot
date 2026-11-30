# Kalshi BTC Chart & Pattern Probability Analyzer

A local web app that mirrors the live BTC chart of the Kalshi **demo** 15-minute market, analyses the price history, and
shows model-estimated UP/DOWN probabilities for 3, 5, 10 and 15 minutes next to the actual Kalshi odds.
Analysis and visualisation by default. Optional auto trading (buys, plus stop-loss sales of what it bought) ("PUT THE HOUSE DOWN", below) is OFF at every launch and needs an API key you enter yourself.

## Run

Requires Node 22.18+ (runs TypeScript directly; no build step).

```bash
npm install
npm start            # http://localhost:5173
npm test             # 43 tests
npm run typecheck
npm run evaluate     # chronological walk-forward report on the stored history
```

Config (environment variables): `PORT` (5173), `POLL_MS` (1000, live poll interval), `MARKET_POLL_MS` (3000),
`BACKFILL_HOURS` (48), `KEEP_HOURS` (72), `STALE_AFTER_MS` (20000), `RETRAIN_MS` (600000), `DATA_DIR` (`data/`, one `obs-<SYMBOL>.jsonl` per asset), `ASSETS` (comma list, default all 12), `BG_POLL_MS` (5000, assets not being viewed), `TRAIN_THREADS` (2),
`KALSHI_API` (`https://demo-api.kalshi.co`), `KALSHI_SERIES` (`KXBTC15M`).

First start backfills ~48 h (about 50 small requests, a few seconds) and trains the models in a worker thread (~7 s).
History is persisted to `data/obs.jsonl`, so restarts only fetch what is missing.

## How the Kalshi chart is read (Stage 1 findings)

* The Kalshi demo **website** is protected by an AWS WAF challenge and renders the chart client-side as SVG with
  no machine-readable values in the DOM. It is not scripted or bypassed.
* The chart itself is fed by **public, unauthenticated JSON endpoints** that the page calls (observed in the page's network
  activity), which this app calls directly instead:
  * `GET /v1/live_data/events/{event}`: 3,601 one-second **CF Benchmarks BRTI** observations `{t (ms), v (USD)}`, the exact series
    drawn on Kalshi's chart and the index the contract settles on. For a finished event the same endpoint returns the
    historical hour ending at that event's close, which is how history is backfilled (one request per hour).
  * `GET /trade-api/v2/markets?series_ticker=KXBTC15M&status=open`: strike (`floor_strike`), open/close time, rules, YES/NO bid/ask,
    last price, volume. (Official documented API.)
* No browser extension is needed: the dashboard talks to the local Node server, which does the fetching, so browser tab
  isolation is not an issue.
* Ingestion: history is loaded once; every poll then merges only observations newer than the stored latest one
  (dedupe by timestamp, float-noise vs real revisions distinguished, out-of-order merged, gaps reported but never filled).
  Polls never overlap, failures back off exponentially (1 s → 60 s), and the connection pill is only `LIVE` while new
  observations keep arriving (`STALE` after 20 s of silence, `DISCONNECTED` on errors, `SERVER OFFLINE` if the browser loses the
  local server). Missed data is refilled from the rolling-hour window on reconnect.
* The live endpoint always returns a full rolling hour (~100 KB) and has no `since` parameter, so each poll downloads that
  window and keeps only the new points. The default 1 s interval is configurable. The webpage is never reloaded.

## Chart

`lightweight-charts` line series styled from the real page (BTC orange line, `#0a0c0f` background, dotted grid, dashed
`TARGET` line, coloured `%` distance to target, ET `HH:MM:SS` axis, crosshair + tooltip). Ranges LIVE/5M/15M/1H/6H/24H/ALL are views
over the same stored history (long ranges draw bucketed real observations: last value per bucket, never interpolated).
New observations are appended with `series.update`; zoom is never reset, and scrolling away stops auto-follow until "Go live".
Derived overlays (5-min MA, pattern support points) are separate, labelled series.

## Methods

**Outcome definitions.** Horizon outcome: `UP = BRTI(t+h) > BRTI(t)`; `DOWN = at or below`; two outcomes, `P(DOWN) = 1 − P(UP)`.
The Kalshi contract is a different event: `YES = avg(60 s of BRTI before close) ≥ strike` where the strike is the 60 s average before open.
They are never conflated.

**Patterns** (`src/analysis/patterns.ts`), evaluated on a window equal to each horizon: uptrend/downtrend (OLS t-stat and R²),
higher-highs/lows and lower-highs/lows (zig-zag swings), consolidation (efficiency ratio and range vs diffusion), breakouts and
failed breakouts, support/resistance tests, double top/bottom, momentum acceleration/deceleration, reversals, volatility
expansion/contraction, short-term mean reversion. Each has direction, match strength (not a probability), interval, supporting points,
status (confirmed/developing/invalidated). Historical outcomes after each pattern come from running the same detector over stored
history; samples overlap, so an "independent" count (`n·stride/horizon`) is shown and `<30` is reported as insufficient.

**Analogs** (`analogs.ts`): the last `h` seconds are resampled to 30 points of volatility-normalised log returns; Euclidean shortlist,
banded DTW re-rank, de-overlapped. Only windows whose outcome was already known at query time are candidates (no look-ahead).
Reports N, UP/DOWN counts, similarity (a shape score, not a probability) and a shrunk similarity-weighted frequency.

**Probability model** (`model.ts`, `logistic.ts`): per-horizon ridge logistic regression on past-only features (multi-scale vol-scaled returns,
trend t-stat, range position, vol regime, mean-reversion stretch, acceleration, pattern score/agreement, analog log-odds).
Validation is chronological walk-forward (expanding window, embargo = horizon, 4 test blocks) against a train-base-rate baseline:
Brier, log loss, accuracy, calibration bins, Platt recalibration. A paired log-loss gain with overlap-adjusted standard error gives
an edge z-score. The published probability is `base rate + w·(calibrated − base rate)` with `w = clamp(z/2.5, 0, 1)`:
**without a validated out-of-sample edge the estimate collapses to the base rate**, no directional call is made, and confidence is capped at "low".
A directional call needs `z ≥ 2` and `|P − 50%| ≥ 3 pp`. 95 % intervals use the effective (independent) sample size.
Expected change = `P·E[up move] + (1−P)·E[down move]` scaled to current volatility.

**Contract model** (`contract.ts`): driftless Brownian motion on BRTI with a 5 m/15 m realised-vol blend, scaled by an empirical
variance ratio (BRTI's 1-second series is smoothed, so multi-minute variance exceeds √t scaling), with exact handling of the partially
observed 60 s settlement average. Replayed over historical 15-minute windows (variance ratios fitted on the first 40 % only).

**Kalshi odds.** Implied P(YES) = mid of bid/ask when the spread ≤ 25 ¢; otherwise the last trade, explicitly flagged; otherwise N/A.
Edges are shown against the executable ask (YES ask, NO ask), not the mid. A horizon panel shows market odds only when the open
contract settles within ±30 s of that horizon; otherwise it says N/A and why. Odds are never borrowed from another market. The
dedicated Kalshi Contract panel always compares the contract model with the market for the real contract.

## Layout of the code

```
src/kalshi/client.ts      endpoints, parsing, implied probability, event tickers
src/data/                 series.ts (dedupe/merge/gaps), collector.ts (backfill/poll/reconnect/stale), persist.ts
src/analysis/             prep, features, patterns, analogs, logistic, model, contract, worker (training thread)
src/server/               engine.ts (forecasts + market comparison), index.ts (HTTP + SSE), api.ts
public/                   index.html, app.js, chartstate.js (tested incremental-update logic), style.css
test/                     43 tests; synthetic fixtures live only in test/fixtures.ts
```

## Known limitations

* **Reliability of predictions.** On the data collected so far the walk-forward results show at best a weak 3-minute edge (z ≈ 1.7, not statistically
  reliable) and no edge at 5, 10 and 15 minutes: the dashboard therefore mostly shows near-base-rate probabilities and "NO CLEAR EDGE". That is the
  intended behaviour; do not read it as a trading signal. Results come from ~2 days of 1-second data; more history will change them. Probabilities are model
  estimates, not proven calibrated ones, and regimes can change.
* The 1-second BRTI series is smoothed/autocorrelated; short-horizon structure may partly reflect that smoothing rather than tradable market behaviour.
* The Kalshi **demo** market is thin: spreads are often 30–80 ¢, so implied odds fall back to the last trade and are poor probability estimates.
  No historical Kalshi quote series is available, so the contract model is validated against realised settlements only, not against market prices.
* Only the 15-minute BTC series has a matching contract (KXBTC5M and KXBTC1H had no open markets on the demo exchange when checked), so the 3/5/10-minute panels have no
  Kalshi odds and show N/A; the 15-minute panel has them only near the start of a window.
* Between windows (a few seconds around :00/:15/:30/:45) the market list can be empty; the UI shows "No open Kalshi market" and keeps the feed going.
* The chart matches Kalshi's data and styling but not pixel-for-pixel (different charting library, no market-window shading, no trade panel).
* The live endpoint is an undocumented front-end API and may change; the documented trade API is used only for market quotes.
* Models retrain every 10 minutes in a worker thread; a restart needs ≥ 40 minutes of stored/backfilled history before forecasts appear.

## Raw call and projected path (added later)

* Header call: plain `UP / YES`, `DOWN / NO` or `NO ANSWER` (too close to call, window closed, or not enough data). No price/edge gating.
  Base is the contract model (chart vs target, time left, volatility) plus small tilts from the nearest horizon model and the look-alike history.
* Projection is drawn on the same chart, continuing the real line: median path (blue dashed) of the ~40 closest historical look-alikes (similarity-weighted,
  rescaled to current volatility) with a 25-75 % band (`src/analysis/projection.ts`). It is recomputed every ~2 s from the newest data, so it moves as the real line moves.
  A grey ghost keeps the projection from 1-2 minutes ago so you can compare it with what really happened; those frozen projections feed the track record
  (direction right, closer than "price stays flat"). If too few look-alikes exist, no path is drawn.
* Edge badge: header shows "CLEAR EDGE" (green glow, tab title gets a star) when the model's win chance for its lean beats the executable ask by >= 5 cents and is >= 60 %;
  "STRONG EDGE" at >= 10 cents and >= 75 %. Otherwise "no clear edge". This compares the model with the (thin) demo book; it is not a validated trading edge.

## Multiple markets

All Kalshi demo 15-minute crypto up/down series are tracked, each independently (own history file, own models, own projection):
BTC, ETH, SOL, XRP, ZEC, NEAR, DOGE, BNB, HYPE (`src/assets.ts`; limit with `ASSETS=BTC,ETH`).
The strip under the header shows each market's call (▲/▼ and confidence) and a ★ when it has a clear edge; click one to switch
(URL hash `#ETH` is remembered). Only the asset open in a browser polls every second; the others poll every 5 s and refresh
their analysis every 15 s. Training runs in a shared pool of 2 worker threads. Notes: newer series (NEAR, ZEC, DOGE, ...) have only
hours of history, so their models and look-alike matches are weaker until more data accumulates.
Prices show as many decimals as the asset needs (BTC 2, XRP 4, DOGE 6).

## Liquidity check and demo / real switch

* The bot reads each open market's **order book** from the Kalshi API (`GET /trade-api/v2/markets/{ticker}/orderbook`, public, no keys).
  Kalshi lists only bids, so buying YES lifts NO bids (YES ask = 1 − NO bid) and vice versa. For the side the bot leans to, it walks that ladder for
  `TRADE_SIZE` contracts (default 10) and reports: fillable / thin / none / unknown, the volume-weighted average fill, and slippage vs the best ask.
* The edge is measured against that **average fill price**, not the headline ask. If the model likes a side but the size cannot be bought
  (nobody offering, not enough size, or more than `MAX_SLIPPAGE` = 5 ¢ of slippage) the header shows an amber
  "⚠ EDGE BUT NOT BUYABLE · DON'T BUY" instead of a clear edge, the chip gets an amber `!`, and the contract panel lists the actual offers per side.
  A missing/stale (>30 s) book counts as "unknown" and is never treated as buyable.
* `KALSHI_ENV=prod` (default, `https://api.elections.kalshi.com`) or `KALSHI_ENV=demo` (`https://demo-api.kalshi.co`); `KALSHI_API=<url>` overrides either (a custom url starts on demo unless `KALSHI_ENV=prod`).
  The header tag shows `DEMO` or `REAL API`, and real-API data is stored in `data/prod/` so it never mixes with demo history. Only public market
  data is used, and the app has no order-placing code or credentials in either mode. Example: `KALSHI_ENV=prod TRADE_SIZE=50 npm start`
  (PowerShell: `$env:KALSHI_ENV="prod"; npm start`).
* Not yet verified against the real API's live order flow: only response shapes were checked (the real host serves the same endpoints and returned data for them).


## PUT THE HOUSE DOWN (one-button auto trading)

Panel under the asset strip. Off at every launch. **PUT THE HOUSE DOWN** starts live buying (a confirm dialog; the real API also asks you to type `REAL MONEY`);
**PAPER** practises with a virtual $1,000 (fills simulated on the real order book, nothing sent); **STOP ALL BUYING**, clicking the button again, forgetting the key or restarting turns it off.

* **No amounts to set.** Stake sizes come from the account's own cash: for each market with a clear, buyable edge it computes the Kelly fraction
  `(p - price)/(1 - price)` using a deliberately discounted model probability (50 % of the model's claimed advantage when "confident", 70 % when "super confident"),
  multiplies by a fraction (Balanced: 25 % of Kelly), and caps it at 10 % of account equity per market. Stronger edges therefore get more money.
* **Spread, never all-in.** Total money at work is capped at 50 % of equity (Cautious 30 %, Aggressive 70 %). If several markets want money at once their stakes are
  scaled down proportionally to fit the cap and your cash; better edges are served first. Orders below $2 are skipped to avoid fee churn.
* **Reads your account and does not counteract it.** Every few seconds it reads cash (`/portfolio/balance`), positions (`/portfolio/positions`) and your resting
  orders (`/portfolio/orders?status=resting`). Money already in a market counts toward that market's target (it only tops up the difference); it never buys the
  opposite side of a position you hold or of a resting order you have placed (including sells), reserves cash for your resting buys, and does nothing if the account
  data is older than 20 s or cannot be read. A last position check runs right before each order.
* **Buys only**: the order code has no sell, cancel or delete path (a test checks the source). Orders are immediate-or-cancel buys at a limit price, never above
  (model win chance - 3 cents), so nothing rests on the book. It stops buying with under 45 s left.
* **Key**: paste Key ID + private key PEM (RSA or Ed25519) in the panel. It goes only to the local server, is held in memory, never written to disk or logs,
  and is verified by reading your account. Demo keys only work on the demo API, real keys only on the real one.
* **Safety plumbing**: server listens on 127.0.0.1 only; trading endpoints need a same-origin page, JSON and a per-run secret token. Orders are logged (no secrets)
  to `data/trades.jsonl` so holdings per window survive a restart.
* **Unverified**: the order and account calls follow Kalshi's docs (V2 order format by default, legacy selectable; a NO buy in V2 is the complementary YES ask) but were
  NOT exercised against a real account here, and the resting-order / position field names are parsed defensively rather than confirmed. Run PAPER first, then LIVE
  on the demo, and check the first fills and the "account as the bot sees it" panel against your Kalshi account before trusting it.
* There is no profit tracking or settlement accounting yet; the model's validated edge is weak, so treat every live dollar as at risk.

## Buying without an edge, and seeing the plan

* By default the bot now buys the side it leans to **even when there is no price edge** (still only if the order book can fill it, it has a call, and it does not fight your
  positions or resting orders). With a clear edge it sizes by Kelly as before; without one it uses a small stake (at most 40 % of the per-market cap, scaled by conviction) and pays at most
  95 cents. Tick "Only buy when there is a price edge" under Options to turn that off. Buying without an edge means paying more than the model's own odds on average, which loses over time.
* The panel shows a **PLANNED** table (each market: will buy / full / not buying and why, side, contracts, highest price, estimated cost, confidence, seconds left, and the queued total),
  a **BOUGHT** card per open window (contracts, side, average price, cost; from the order log plus what your account shows), a green banner on every fill, and the full order log.
  While OFF it is a preview: nothing is sent.

## Demo <-> real Kalshi switch

The header has a **DEMO | REAL** switch (no restart). DEMO = demo.kalshi.co (`demo-api.kalshi.co`), REAL = kalshi.com (`api.elections.kalshi.com`).
The server starts on REAL (kalshi.com) unless you set `KALSHI_ENV=demo` (PowerShell: `$env:KALSHI_ENV="demo"; npm start`). Trading still starts OFF with no API key.

* Switching to REAL asks you to confirm and type `USE REAL KALSHI`; an orange "REAL KALSHI" banner and header line stay up while it is active. Switching back to DEMO asks for a simple confirm.
* A switch swaps the whole server-side runtime: market data, models, the perpetuals service and the trader. **Trading is turned OFF and any API key you entered is forgotten**
  (keys are per site: a demo key will not work on the real site and vice versa), so you must connect a real key again and arm it deliberately.
* Data is stored separately (`data/` for demo, `data/prod/` for real), so the two never mix. The perpetual is `KXBTCPERP1` on demo and `KXBTCPERP` on the real site.
* Real market data was checked read-only: all nine 15-minute series list an open market on the real site and the perpetual's candles and funding load. Nothing was ordered on the real site.
* The 15-minute markets are BTC, ETH, SOL, XRP, ZEC, NEAR, DOGE, BNB and HYPE (ADA, BCH and TON were removed).

## Constant learning from real results

Every closed window teaches the bot, using Kalshi's actual settlement (`result` of the market), whether or not it traded. Everything is stored in `data/learning.jsonl`
(`data/prod/` for the real site), so it survives restarts. Code: `src/learning/learner.ts` (data, calibration, statistics) and `src/learning/playbook.ts` (journal, reviews, rules).

**Every trade writes a journal entry** (PUT THE HOUSE DOWN panel, *Journal* tab):
* At the moment of the trade: **what it did** (contracts, side, price, limit, plan, time before close), **why** (the reasons from the signal, sizing, calibration) and **the pattern it saw**
  (named chart patterns per horizon with strength and status, the short-horizon calls, look-alike history, the projection).
* When the window settles (win *or* loss): **what happened** (result, P&L, how the price moved, how far against the trade it went at worst), **what did not go as planned** (partial fill, worse price,
  expected win that lost, price drift, a "win" that was lucky), **why**, and **what to do next**.

**"What to do next" is applied.** Each lesson from a loss becomes a rule in the playbook, stored with the reason it was wrong, e.g. *"do not buy without a price edge at 85¢ or more"*,
*"in the last 2.5 minutes only buy if the price is more than 1 standard deviation from the target"*, *"when the short-horizon models disagree, buy half as much"*,
*"for ETH require 1.2 standard deviations of distance"* (volatility was underestimated), *"for SOL require more distance when the chart and official targets differ"*, or a pattern-specific cut when no other flaw exists.
Before every buy the trader consults the playbook: a matching rule blocks the trade ("lesson R3 applied: ... learned because ...") or shrinks the stake. Repeating the same lesson reinforces the rule instead of duplicating it.
Rules have to earn their keep: each time a rule blocks or shrinks a trade, the prevented trade is scored against the real result, and a rule that blocked 8+ trades that would have averaged a profit is retired ("too cautious").

**Also learned from every window (not just trades):**
* Snapshots of the call at 10, 5, 3 and 1.5 minutes before close, scored against the real result.
* **Calibration**: the model's P(YES) is re-mapped to what really happened (slope and shift with a ridge toward "no change", shrunk by how little data exists; per asset after 40 results, otherwise pooled), applied to the header call, the edge and the trader, and checked on windows not used for fitting.
* **Statistical blocks**: situations (edge or no edge, price band, time left, distance to target, model agreement, asset) that lost at least 4 cents per contract after fees over 12+ effective cases (t <= -2), with a 3-day half-life; they lift by themselves when results improve.
* The *WHAT IT HAS LEARNED* panel shows the playbook (each rule, why it exists, how often it fired, whether it proved right, retired ones), the corrected confidence and the statistical blocks. If the running server is older than the learning code, both panels now say so instead of sitting on "loading".

**Limits**: needs data (a few hours of windows before calibration moves, days before statistical blocks mean much); one loss can write rules from a single sample, which is why rules are tested against what they blocked and retired when wrong; and it cannot make a market with no edge profitable, only stop repeating measured mistakes.

## Open vs pending positions, and settling pending ones ourselves

The **Positions** tab of PUT THE HOUSE DOWN now separates three states (they used to be mixed together):

* **OPEN**: the 15-minute window is still running. The outcome is not decided. It shows time left and whether the leaned side is currently ahead or behind the target, and by how much.
* **PENDING**: the window has closed but Kalshi has not paid out yet. We do not wait for the website: the contract's rule (average of the 60 seconds before close vs the average of the 60 seconds before open) is computed from the same
  one-second price feed (`src/learning/localResolve.ts`). A clear margin is called immediately as **"our own reading"** (YES or NO won, your side wins or loses, estimated P&L) and recorded, journalled and learned from right away, while it keeps
  asking Kalshi in the background.
* **SETTLED**: confirmed by Kalshi (shown for an hour).

Safeguards, because the chart feed is not byte-identical to Kalshi's official index (it has differed by tens of dollars):
* A window is only called by us when the margin is larger than 0.02 % of the price **and** the feed measured against its own opening average agrees with the feed measured against Kalshi's published target. Otherwise it says "too close to call ourselves" and waits for Kalshi.
* Kalshi's result always wins. When it arrives the record is marked confirmed; if it differs, the trade is corrected (win/loss, P&L, review rewritten as "our own early reading was wrong") and any rules written from the false loss are withdrawn.
  The panel counts how often our reading and Kalshi's agree (`localResolution` in `/api/learning/state`).
* Windows' open/close times and targets are remembered (`window` events in `learning.jsonl`) so a window can still be settled after a restart; positions on your account that the bot did not open are looked up the same way.

**Pending -> settled fix:** a closed position now moves out of PENDING as soon as Kalshi's official result is known (Kalshi finalizes a window within seconds of its close),
checked directly against the market's `result`, whether or not the learning journal has that trade. Older orders that only exist in the order log used to stay pending forever; they now settle (P&L from your average price,
contracts and the estimated fee) and drop off the list an hour after close. Unresolved ones are re-checked every 15 seconds.

**Partial depth:** if fewer contracts are offered than the size it was testing (for example 2 of 10), it no longer refuses. Anything offered within 5 cents of the best price is usable, and it buys all of it (up to what its budget and
price ceiling allow). Only "less than one contract offered near the best price", or nobody offering at all, counts as not buyable.

## Pattern memory refresh after every window

When a 15-minute window closes (the open market rolls to the next one), each market's engine immediately takes a fresh snapshot of its whole stored price history, which now includes the window that just ended,
and retrains right away instead of waiting for the 10-minute schedule (`noteMarket` / `shouldTrain` in `src/server/engine.ts`). That retrain rebuilds everything pattern-related: the logistic models, the historical outcomes after each detected pattern
(so newly formed patterns and their results are included), the look-alike (analog) index and the variance ratios used for the projection. The Pattern & analog evidence section shows when it happened, how long it took and how many new observations it learned from
(also in Diagnostics and `/api/state` as `patternRefresh`). Training runs in the shared worker pool, so the nine markets queue up behind each other rather than blocking the page.

## Profit-focused buying (any profit counts)

The bot no longer waits for a *big* edge. A buy qualifies when its **expected profit after Kalshi's fee is positive**, however small (at least half a cent per contract):
`expected profit = model win chance - price - fee`, with the fee estimated as 7% x price x (1 - price) rounded up to a cent (`src/kalshi/fees.ts`).
The old requirements (5-cent gap, 60% win chance, 95-cent price cap) are gone, so thin edges and near-certain 95-99 cent contracts that still clear their fee are bought.
* Sizing: fractional Kelly on the all-in cost (price + fee), trusting 80-90% of the calibrated edge (the probabilities are already corrected by the learning loop); a profitable trade never rounds down to nothing (minimum stake about $3).
* Price ceiling per contract: the highest price that still earns at least 0.5 cent after the fee (e.g. up to 97 cents for a 99% shot).
* Default is now **profit-only** (buys with no expected profit are off); untick the Options checkbox to also buy the leaned side when no profit is expected.
* Each plan row and journal entry shows the expected profit per contract after the fee.

## Tight markets (YES and NO prices close together, margins thin)

Near 50/50 with a tight bid/ask the profit over Kalshi's fee is tiny, so small errors decide whether a trade pays. Three improvements:
1. **Per-order fee** (`src/kalshi/fees.ts`): Kalshi charges 7% x contracts x price x (1 - price) once per order, rounded up to the cent. Per-contract rounding overstated the fee by up to ~14% at 50 cents
   (1 contract pays 2c, 40 contracts pay 70c = 1.75c each) and rejected thin trades that really pay. Edges are judged at the size actually bought, and each order's expected profit is re-checked with its exact fee.
2. **Choose the side by profit, not by lean** (`pickSide`): both YES and NO are priced; the one with a positive expected profit after the fee is traded even when the model's lean is slight or points the other way (the book can price NO too low while the
   model leans YES). The old "too close to call" dead zone only applies when neither side pays.
3. **Learn how much to trust the market's price** (`refitBlend` in `src/learning/learner.ts`): in tight, liquid markets the mid price is informative. From the windows where a tight mid was recorded it learns a blend of the model and the market, and adopts it only
   if it scores better on windows it was not fitted on. Where the model is just noise next to the market, it pulls the probability toward the market so fake "edges" disappear; where the model really is better, it keeps the model. Status shows in the learning panel.

## Ledger (demo and real) and obvious paper results

**LEDGER tab** (`/?tab=ledger`, `src/ledger/ledger.ts`): your own record of every order the bot filled, **paper and live**, kept separately for **DEMO** and for **REAL**.
It is built from each environment's saved order log (`data/trades.jsonl`, `data/prod/trades.jsonl`) and Kalshi's official result for each window, and can be read for either environment at any time (the DEMO | REAL buttons on the
ledger choose which ledger you are looking at, independent of the server's running environment). Settled results are cached in `ledger-results.json` next to the log, so they are never looked up twice.
* Top: **PAPER** and **LIVE** totals side by side. Paper trades say **WOULD HAVE WON / WOULD HAVE LOST** ("if these had been real, would they have made money?").
* Net profit/loss after fees, win rate, average per trade, return on money put in, best/worst, open (window running) vs pending (awaiting result), a running profit/loss curve.
* Every trade: time, PAPER/LIVE, market, side, contracts (of requested), price, cost, fee, result, profit/loss and return, and *why it bought*. Breakdowns by market and by day (ET).
* **Download CSV** (`/api/ledger.csv?env=demo|prod&mode=all|paper|live`) for your own spreadsheet.

**Paper results in PUT THE HOUSE DOWN**: a prominent amber card shows, for the current environment (REAL Kalshi or DEMO), whether paper is running, the **would-have P&L**, trades won/lost, and the latest paper trades with WOULD HAVE WON/LOST and the profit or loss,
with a link to the full ledger. Paper fills are simulated against the real order book at the moment the bot would have ordered, so they are close to (not exactly) what a real order would get.

## Saved learning, fast header ledger, accurate account figures

**Nothing is lost if the connection drops or the app closes.** Everything the bot learns is written to disk as it happens and read back at start-up:
* `data/learning.jsonl` (REAL: `data/prod/`): every snapshot, trade, rule, review and outcome (append-only; a damaged line is skipped and counted, not fatal). A dated copy is kept in `data/backups/` (at most one per hour, newest 8 kept; `src/persist/atomic.ts`).
* `data/perps-paper.json`: the perpetual paper account, open position, trades, journal, learned rules and settings. Written atomically (temp file, previous good copy kept as `.bak`) and restored from the backup if the main file is damaged.
* `data/trader-settings.json`: risk level, "only buy with expected profit" and asset choice. Trading **mode is never saved**: it always starts OFF, and the API key is never written anywhere.
* The "What it has learned" panel shows a 💾 line: what was restored at start-up, file size, newest backup.

**The header is a fast ledger** (`public/header.js`, `/api/ledger/brief`): account cash and total, paper and live profit **today and all time** with win/loss record, the perpetual paper account (value, profit, long/short/flat, BUY/SELL NOW), and a chip for every position: open (ahead/behind by how much, time left), pending (awaiting payout, would win/lose), and results from the last 10 minutes. Click it for the full ledger.

**PUT THE HOUSE DOWN > Paper trading** is now a collapsible card; its summary line shows the would-have profit, record and undecided count.

**Cash and total are exact now**: paper total = $1,000 + profit already made by settled paper trades; cash = total minus money riding on running or awaiting-payout windows (cost + fee). Live total = Kalshi's own `portfolio_value` for positions plus cash (falls back to positions at cost, and says so); figures show cents and how old the Kalshi reading is.

## Layout and features now (PUT THE KIDNEY DOWN and prediction practice removed)

* **Removed**: the prediction-practice panels, the prediction bets / "PUT THE KIDNEY DOWN" (paper and real), its journal and tab, the track-record trust option and the what-if tables. Their saved files (`predictions.json`, `betjournal.json`, `trades-pred.jsonl`, `pred-settings.json`) are left on disk, untouched, and nothing reads them. **PUT THE HOUSE DOWN is kept**, with its own learning (calibration, the playbook of rules written after mistakes, journal).
* **Tabs**: 15-MIN MARKETS (PUT THE HOUSE DOWN first, then the chart and learning) | **CHARTS** | JOURNAL | LEDGER. A *Machine Learning* button and the quick ledger strip stay in the header.
* **Machine Learning mode** (button in the header, saved across restarts): paper only, the aim is lessons rather than profit; real-money trading is disabled while it is on; paper bets are small and also made where no profit is expected. Outside it the focus is steady profit: a buy needs positive expected profit after Kalshi's fee, however small, sized by confidence (more money the surer the call, never the whole account; 1.5x on accounts under $500, max 20%), betting the **predicted side** (never the other side because it looks cheap), and not buying a side the price is already on the wrong side of unless 93%+ sure.
* **Reset paper P&L**: buttons in the PUT THE HOUSE DOWN paper card and on the Ledger tab put the virtual $1,000 paper account back to zero profit and loss without deleting anything (earlier paper trades stay in the order log and stop counting). Real trades are never reset. The perpetual's paper account has its own reset.

### CHARTS: several graphs at once

Open up to six live graphs side by side (any of the 15-minute assets), in 1 to 3 columns, over 5 min to 24 h. Each shows the live price, its 15-minute **target line**, the bot's call and countdown, and the projected path (purple dashed). Your choice of graphs, columns and range is remembered in the browser.

## Three traders, one panel (current design)

Only three traders remain: **Paper** (the learning trader, class `Trader`), **Sniper** and **Sniper 2**. The perpetual tab and paper trader, the swing trades ("treating the prediction like a market") and "Both" were removed (their old data files stay on disk, unused).

**Buttons**: one pair per trader, FAKE MONEY next to REAL MONEY (Paper, Sniper, Sniper 2, Spicy Sniper, Amalgamation), then Stop all. Each starts or stops that one trader. In the TRADERS tab the Paper / Real money switch above a trader's trades follows what that trader is running (Real money while it runs on real money, else Paper); a switch you click is kept for that trader only, until its mode changes. Real money needs a connected key, one OK in the confirmation dialog (nothing to type; the page sends the server its confirmation words itself) and is blocked in Machine Learning mode. Everything starts OFF every launch; the API key lives in memory only.

**Shared options** (Options menu): risk level and "Only buy when profit is expected". They apply to every trader and to PUT THE HOUSE DOWN (the server copies them from the main trader to Sniper and Sniper 2). **Stop-losses** are a checkbox for Paper and one for Sniper (Sniper 2 always has its own). A stop sells, and the real-money path is buy-only, so stops work on paper only. **Paper balance** is a number you type (`POST /api/paper/start {usd}`); every paper account starts from it.

**Loss = the cost of everything**: contracts × price + Kalshi's fee. All profit figures come from `src/ledger/profit.ts` (ended-for minus bought-for, minus fees), including the learner's journal; cards show the breakdown.

**Journal tab**: one list under PAPER TRADING with the journals of Paper, Sniper and Sniper 2 together, newest first, each labelled.

**Shared 15-minute clock** (`src/windowclock.ts`): every Kalshi 15-minute market closes on a quarter hour. A trader only considers a market whose close time is the current window's end (3 s slack); right after a window ends the old market is "previous window" and ignored until the new market is picked up, and time left is always measured against the wall clock. The panel shows the countdown.

**Dips are not free profit**: while any trader runs, every asset is polled every 1.5 s and re-projected at least every 1.5 s. A buy is also held back when the projection is more than 3.5 s older than the newest price, when the price moved at least one model SD in 30 s and has not settled (under 0.25 SD of range in 8 s), or when no projection has been issued since the move's extreme.

**Sniper**: acts in the last 5 minutes, waits as late as it can before a contract reaches 98-100¢, and buys only when every projection line (typical path, middle band, extreme-volatility edge, the earlier projection) and the price itself are on the winning side and agree with the prediction. The less time left, the less margin and model confidence it needs (time factor 0.6-1.75 on the required distance; model sureness 93% to 99%). Prices: 94-99¢ normal, 87-93¢ only when 100% obvious (1.4× the distance), 80-86¢ only in the last 2.5 minutes and extremely obvious (2×). It must still leave a profit after the fee, and with "Only buy when profit is expected" ticked it must also be expected. Paper: a price stop plus a thesis stop (price crosses the line). The Sniper journal raises its requirements after repeated losses.

**Sniper 2**: waits for a side to reach 85¢; with under 2 minutes left and the price on the right side of the target it buys when the model's chance for that side is above its threshold (starts at 60%; the journal moves it within 50-70%: two losses raise it 5 points, three easy wins lower it 2), and sets a 25¢ stop-loss (20-30¢) below the price paid. Note that with "Only buy when profit is expected" ticked, an 87¢ contract needs about 89%+ chance, so Sniper 2 will rarely buy; untick it (paper only) to let the 50-70% threshold decide.

API: `/api/algo/state?which=paper|sniper|sniper2`, `/api/algo/journal?which=sniper|sniper2`, `POST /api/algo/mode {which, mode, confirm, confirmReal}`, `POST /api/algo/config {which, stopLoss}`, `/api/paper/state`, `POST /api/paper/reset {which}`.

**Manual stop-loss** (the "stop-loss" row under the trader picker, saved per trader): *sell when the bid is N¢ below the price paid* (blank = automatic: 18¢ Sniper, 25¢ Sniper 2, 35% of the price for Paper), *stays there N seconds* before it sells (stops a thin book's momentary low bid from selling), and for Sniper *also sell if the price crosses the line by X SD* (untick to turn the thesis stop off, or raise the distance). Changes apply at once to open protected buys. `POST /api/algo/config {which, stopCents, stopHoldSec, thesisStop, thesisSd}`.

**Copy with real money**: every paper trade (Positions, Attempts, paper results, Paper/Sniper/Sniper 2 journal cards) has a *Copy with real money* button. It first asks the server what it would do (`POST /api/copy-real` dry run), shows it, and buys on a single OK (nothing to type). It buys exactly the same contract (the same market and the same side) and never another coin or market: if that one cannot be bought (its window has ended, under 10 s left, nobody selling that side, or above 99c) it says why and buys nothing. The order book is fetched again first when it is over 3 s old, and the confirmation shows what the paper trade paid against the price now. Size = the paper trade's, cut to your cash and the order book. One buy only (never a sell), no stop-loss, logged as a live order in the ledger.

**Real-money stop-losses** (this replaces the earlier buy-only rule, by your request): the stop-loss options, widths, confirm time and thesis stop now apply to real-money trades exactly as to paper ones. A real buy gets a guard; when its stop is hit the bot sends one immediate-or-cancel SELL for the contracts it bought (never more than the account holds, a few cents under the bid, retried if only part fills). Guards are saved in the order log and re-armed after a restart once you reconnect the key; they stay active while a key is connected even when the trader is switched off, and also run in Machine Learning mode (a stop only sells what the bot already bought). Copy-with-real-money buys are guarded too. The bot never cancels orders and sells nothing it did not buy.

**Take-profit (Paper trader only)**: a Paper buy made in the first 5 minutes of a window (10+ minutes left) gets a take-profit: when the contract's bid reaches the price paid + a target (starts at 32�, inside your 25-40� range; never set when it would be above 97�) the position is sold (paper, or real money with the real-money stop-loss machinery). Every such buy is also watched to the close (its bid every 2 s), and once the result is known the whole trade is replayed at every target from 10� to 60� (with the same stop-loss) to see whether selling earlier or later would have made more; the journal line says what happened, the best target in hindsight and the profit at each. Over the last 40 watched buys the learned target moves toward the level with the best average profit (smoothed, at most 2� per review, only for a clear gain, after 5 finished buys). The *Take-profit (Paper)* row in the panel (visible when Paper is selected) shows the target changing live, the profit-per-contract curve, the latest changes and recent trades, and lets you switch it on/off or use your own target (5-90�). Saved in `data/takeprofit.json`; `POST /api/algo/config {which: paper, tpOn, tpAuto, tpCents}`.

**Faster real orders**: the Snipers no longer have a cool-down (they buy a window once, at the last moment) and send every queued buy in the same tick, within the cash; the Paper trader's pause between orders in one market is 2 s (was 6 s). A real order is priced from the order book at send time: if the ask already ran above the planned limit it is not chased (logged as "price moved"), and the limit is never more than 2¢ above the current ask. A fresh account read (under 6 s old) replaces the extra position call before each order.

**Trades section, ledger tabs, learning** (latest changes): the old Positions tab is gone. Under each trader, the *PAPER TRADING* section holds the open/pending position cards and every trade in a scrolling list (no cap to click through); while a trader trades real money it turns into a red *REAL MONEY* section (toggle Paper / Real money at its top). "Copy with real money" shows only while the trade's 15-minute window is still open. The LEDGER tab has a tab per trader (Paper, Sniper, Sniper 2), each reading its own order log. Paper's take-profit panel and the new stop-loss panel both watch **every** Paper buy (early or late, top-ups included) and replay it at other targets / stop widths; the automatic stop width is a multiple of the basic 6-30¢ width that moves at most ×0.1 per review (only when "automatic width follows what it learned" is ticked and no manual distance is set). Sniper traders show their own learned settings and changes in the same place. A key file holding the Key ID and the private key separated by a space (or pasted into either box) fills both boxes. V2 NO fills are converted back from YES terms, so cost and profit match what Kalshi charged.

**Chart snapshots and the pattern check** (JOURNAL tab): a minute after each window closes, every finished buy of Paper, Sniper and Sniper 2 gets a chart snapshot (data/snapshots.jsonl): the coin against its line over the 15 minutes, where it bought and sold, and the other coins lined up with it at the buy. Heights are in the coin's own "one-minute moves", so any two coins compare directly. "Compare with similar past trades" lays the 12 most similar past buys next to it with their results. The pattern check at the top counts the buys at 88c+ in the last 3 minutes, split by the warning sign (a sharp move its way of 1.5+ SD in the 5 minutes before, or 3+ other coins moving the same way), and shows the late losses side by side. Trades older than the 72 hours of feed kept in memory are read once from the saved obs files. A Paper trade sold early by its stop-loss or take-profit now shows that sale as its result, with the window's end as what holding would have done.

**Warning-sign rule (automatic, per trader)**: a buy at 88c+ with 3 minutes or less left, made right after a sharp move its way (1.5+ SD in the 5 minutes before) or while 3+ other coins made the same move, is bought only while that setup has been paying for that trader. Each trader keeps the last 30 such setups (data/warngate-paper.json, -sniper.json, -sniper2.json), the bought ones and the skipped ones, scoring a skipped one as if it had been bought and held. It stops buying them when it is under 25% sure they pay at the prices paid (the chance their real win rate beats price plus fee, from a Beta posterior), and buys again when over 60% sure, after at least 8. A market skipped this way is left alone for the rest of its window. The record starts from the past trades in the chart snapshots; until that is read, such setups are skipped. Snapshots taken before every coin's feed had loaded are retaken once at start-up.

**Stop-loss switches**: every trader (Paper, Sniper, Sniper 2) has a stop-loss on/off switch, both in the row under the trade buttons and as "on" in its stop-loss panel. A switch applies at once: switched off, open positions are no longer sold by a stop either and are held to the end (Paper's take-profit still sells); switched on again, positions that still have a stop are protected again. A buy made while it is off gets no stop, and its decision note says so.

**Spicy Sniper** (fourth trader): Sniper's brain (the same last-5-minute window, 80-99c range, projection-line checks, 'obvious enough for the time left' test and warning-sign rule), but it trusts itself to be right 95% of the time: where Sniper's learned settings ask the model for up to 99.5%, 95% is enough for it. It bets 2.5x Sniper's stake in one market (at most half its account: 22.5% on cautious, 37.5% on balanced, 50% on aggressive) and can have 25 points more of its account at work at once (55/75/95%). Each bet is a share of its current balance, so its winnings go straight back into the next bets. It has the same stop-loss as Sniper (a price stop at the width its journal learns, plus the line-crossing stop; its own on/off switch and panel) and a take-profit like Paper's, made for late buys: every buy gets a target 1-20c above the price paid, never above 99c (a higher one sells at 99c). It starts at 20c, which for its 80-99c buys means selling at 99c, and the target learns from replays of every buy, the same way Paper's does. A sale by the take-profit is written up in its journal as a take-profit (it never widens the stop). Until it has trades of its own it starts from what Sniper has learned, and its warning-sign record starts from Sniper's. Its own files: trades-spicy.jsonl, spicy-settings.json, spicyjournal.json, takeprofit-spicy.json, warngate-spicy.json, ledger-results-spicy.json; it has its own paper account, LEDGER tab button, JOURNAL filter and header chip.

**Chart check while a stop waits** (every trader, on by default; 'watch the chart while a hit stop waits' in each stop-loss panel): when a stop is hit, before it sells the trader looks at the chart's move over the last 5 seconds toward the position's side, in the coin's own one-minute moves. A clear turn back (+0.15 or more) holds the sale off: at most 30 s, never once the bid is 10c under the stop, and stops still never sell with under 45 s left; if the bid comes back above the stop, nothing is sold and the stop stays armed. A chart still moving against the position (-0.03 or less) sells at once, without waiting out the confirm time. Otherwise the confirm time applies as before. The open position card shows the waiting stage (held off, confirming, selling), the sale reason says what the chart did, and each journal's stop lesson compares a hold-off with selling when the stop was first hit. Why +0.15: in the 287 real stop-outs up to Nov 2, 9 of the 12 stopped during a turn that strong would have won if held (38% overall); a smaller turn was no better than average, and replaying Paper's recorded bids, holding off on any turn back made the stops worse.

**TRADERS tab**: the PUT THE HOUSE DOWN panel (15-MIN MARKETS tab) holds the controls: the trade buttons, the stop-loss switches, the paper balance and Options, the API key, and the stop-loss and take-profit panels, which have their own trader picker ('Stop-loss and take-profit of'). Each trader's account, its PAPER TRADING / REAL MONEY results (open positions and every trade), and its next orders and attempts are on the TRADERS tab, with its own trader picker; links lead from one to the other.

**Header (now)**: only the DEMO | REAL switch with the Machine Learning button, the status block (LIVE pill, armed pill, last observation) and, beside it, the quick ledger (it drops below the status block only on a narrow window). The price, coin name and market/target lines are gone from the header; the chart, the market chips and the Kalshi contract card show them.

Order books refresh every 3 s (FAST_BOOK_MS) for a market where any trader holds a position. Position cards and the ledger show each buy-and-sell round of a market separately. (Market Player, a trend trader added on 2026-11-13, was removed on 2026-11-25; its old files in the data folder are left untouched and no longer read.)
**Trend stop** (every trader, off by default): a second kind of stop-loss, set per trader in the stop-loss panel of PUT THE HOUSE DOWN ('trend stop'). Instead of the contract's price it watches the coin's chart: it sells when the coin has moved the set number of its usual one-minute moves (default 1.5, 0.3-10) against the position in the last 60 s and at least 0.3 the same way in the last 15 s. While it is on, the price stop (cents below the price paid, its confirm time and its chart check) is not used; Sniper's line-crossing stop, and the take-profit still apply, and the stop-loss on/off switch still switches it off. It applies at once, also to open positions, and to real money like the price stop. Sales read 'stop-loss (trend)'. The journals record no price distance for such buys and do not learn a stop width from them. The default of 1.5 is a starting value, not tested on past data. Settings: stopTrend, stopTrendMoves. Code: trendRead in src/trading/trader.ts, test/trendstop.test.ts.

**Amalgamation** (sixth trader, key 'amalgam'): a combination of all the others. Its own mind picks a side: the model's chance, nudged by the coin's trend over the last 60 s (3 points per one-minute move, at most 2 moves); it needs 58% before it does anything. Then it asks every other trader (Paper, Sniper, Sniper 2, Spicy Sniper) whether buying that side is a good trade by that trader's own way of thinking and with what that trader has learned (Trader.opinion: Paper = its prediction is worth more than the price plus the fee; Sniper / Spicy Sniper = every projection line on that side, clear enough and the model sure enough for the time left; Sniper 2 = price on that side of the line and the model above its threshold). The question is 'is this a good trade', not 'would you buy it this second': each trader's own timetable, price band and cash are left out. Each answer counts for the trust that trader has earned, and it buys when the trusted share that said 'good trade' reaches what it needs (50% to start). It decides from 14 minutes to 1 minute before the close, pays 10-95c, stakes the risk level's per-market share (6/10/15%), buys a market once a window and holds to the end under the usual stop-loss settings (no take-profit). It learns two things from every call of its own mind, bought or not, once the window's result is known: (1) trust: each trader's answer is scored (good trade and the side won, or not a good trade and it lost, is right) and its trust is its share of right answers over its last 80, started at 50%; (2) how much agreement it needs: it replays its last 40 calls at every needed share from 30% to 90% and moves its own by 5 points toward the one that would have made the most (after 12 finished calls; a skipped call counts as 0), so approving losers raises it and skipping winners lowers it. Its panel on PUT THE HOUSE DOWN (pick Amalgamation) shows the needed share, each trader's trust, the replay table, the changes and every call; you can set your own needed share there. Nothing about it has been tested on past data: 58%, 50% and the nudge are starting values. Files: trades-amalgam.jsonl, amalgam-settings.json, amalgamjournal.json, amalgam.json (the council: trust, needed share, calls), warngate-amalgam.json, ledger-results-amalgam.json. Code: src/trading/amalgamation.ts (the council and its learning), tryAmalgam and opinion in src/trading/trader.ts, test/amalgam.test.ts.

**Fresh prices for every buy** (2026-11-25): a buy, paper or real, is priced and filled from an order book at most 3 s old (FRESH_BOOK_MS); an older one is fetched again first, and if the price has run above the plan's limit the buy is not made (logged as blocked: 'not chasing it'). Before this, paper buys filled from books up to 30 s old while real orders met the current price, so about half of all real orders found nothing at their price and did not fill, and paper traded more than real money could. While any trader runs on real money, every coin's order book is refreshed every 3 s. Real-money trader buttons, badges and the real-money trades section are green (the --real color in style.css).

**BOTS LIVE tab** (2026-11-25): every trader's decision tree, live (refreshed every 1.5 s while the tab is open). Each tree is the checks a market goes through before that trader buys it, top to bottom (src/trading/trees.ts); each coin sits at the step that stopped it (hover for the reason), or at BUY when it got through every check. Click a coin to follow it through every trader: steps it passed, the one that stopped it and why, and for Amalgamation each trader's answer and trust. Each card also shows the trader's mode, cash, positions held and its latest buys and sales. A trader that is OFF still shows what it would do. Every plan row now carries the step it stopped at (PlanRow.step, plus PlanRow.votes for Amalgamation); the data comes from GET /api/bots/live. Code: public/bots.js, test/trees.test.ts.

**Every decision** (BOTS LIVE tab, 2026-11-25): a log of every decision of every trader, newest first: the step of its tree that stopped a market and why (REJECTED, WAITING or ALREADY TRADED), or a BUY, then what came of each order (filled, not filled, skipped because the price moved, error) and every sale. Filters: trader, coin, All / Rejected / Bought, and pause. A decision is written when it changes (another step, state, side, or a reason that differs in more than its numbers) and has held for two plans in a row (a buy at once); while it stays the same it is one row with how long it lasted and the newest figures. The newest 4,000 decisions per trader are kept in memory, so the log starts empty after a restart. Data: GET /api/bots/decisions?which=&coin=&outcome=all|no|buy&limit=.

**Reset real-money P&L** (2026-11-25): next to every paper reset there is now a real-money one: in the TRADERS tab's Real money view (per trader) and in the LEDGER tab (both buttons, for the trader and environment on show). It starts that trader's real profit and loss count from zero as of now; earlier real trades stay in the order log but stop counting in the P&L, the ledger and the header. Nothing changes on Kalshi (balance, positions, open orders). Kept in paper-reset.json (field live) in that environment's data folder; the LEDGER tab's resets apply to the environment it shows. Route: POST /api/live/reset {which, env}; /api/paper/reset also takes env now.

**BOTS LIVE, simple view** (default, 2026-11-25): pick a trader at the top (each button says how many coins it would buy now, or its closest one). Then one line per coin, closest to buying first: its side and how sure the trader is, a status (WILL BUY / BUYING NOW / NOT NOW / WAITING / ALREADY HOLDS IT / DONE THIS WINDOW), a bar of how many of the trader's checks it passes, 'Why not now' (the check that stopped it and the trader's reason) and 'Next' (what has to happen before it would buy, in plain words, with the numbers: time to wait, how sure the model is against what it needs, how much of the council agrees, ...). The 'Decision trees' switch shows the earlier view of every check of every trader. Code: public/bots-simple.js, test/bots-simple.test.ts.

**Header** (2026-11-25): its three parts sit on top of each other (environment, Machine Learning and key buttons; connection status; quick ledger). The 🔑 button connects, refreshes or forgets your Kalshi API key in a dialog (it moved there from PUT THE HOUSE DOWN; the key is still held in memory only). The quick ledger (#fl) shows only the traders that are running, fake or real money, each with its cash, total, profit today and all time, and its positions; a trader that is OFF is not shown. Code: public/key.js, public/header.js.

**Layout** (2026-11-25): PUT THE HOUSE DOWN and the 15-MIN MARKETS tab are gone; the page opens on TRADERS. At the top of TRADERS: what the traders are, the paper balance, Options (risk level, only buy when profit is expected) and Stop all. Then pick a trader: its 15-minute clock, its own FAKE MONEY and REAL MONEY buttons, its stop-loss (the 'on' box is that trader's stop-loss switch) and take-profit (and, for Amalgamation, its council), then its account, positions, results and orders. The single chart, the coin strip and the Kalshi contract card are gone: every graph on the CHARTS tab now also shows the time and price under the mouse, where the projection ends (typical path, middle half, extremes), Kalshi's YES/NO bid and ask against the model with the target, and the projection's track record. A new HOW? tab (pick a coin) holds what it has learned, the prediction horizons, the pattern and analog evidence and the diagnostics (public/app.js). The tab bar stays in view under the header while scrolling.

**BOTS LIVE, Chart view** (2026-11-25): pick a coin; its live chart for this 15-minute window (price, target line, projection: typical path, middle half, extremes) with a marker for every buy, order and sale any trader made on it. Under it, one lane per trader on the same time axis: green while it would buy, red while it says not now, amber while it waits, blue while it holds or is done for the window. Move the mouse over the chart or the lanes and the panel beside them shows what each trader decided at that moment, why, and what it was waiting for (with no mouse on it: right now). Lanes are drawn from the decision log, so they start when the server started. Code: public/bots-chart.js.

**STALE fix** (2026-11-25): STALE in the header means no new prices have come in for that coin for 20 s (STALE_AFTER_MS). On 2026-11-25 three coins (BTC, SOL, DOGE) stayed STALE for good after a few minutes: their price polling had stopped (9 polls in 10 minutes, no errors), which only a restart fixed. The price poll is now always scheduled again, even after an error in it, and a poll that has not come back after 30 s (POLL_HUNG_MS) is given up and tried again. test/feedhang.test.ts covers it. (Separately, 'stale' next to a real-money trader's cash in the header means your Kalshi account has not been read for 30 s; the 🔑 dialog's Refresh account shows why.)

**STALE fix, part 2** (2026-11-25): the first fix only helped once something called the poll again; the poll loop itself was still waiting on a poll that never came back (BTC: 284 polls, then none for minutes, no error). Now every Kalshi data request has a hard deadline that covers reading the reply too (10 s; it now fails with 'Kalshi did not answer within 10s' instead of waiting forever), and the poll loop stops waiting for a poll after 30 s and starts the next one. test/feedhang.test.ts covers both.

- Header: shows only active positions (open or awaiting payout) of every trader. Every buy or sale by any trader pops up in the top right corner (GET /api/trades/recent?since=ms).

- The trader formerly named "Paper" is now shown as "Default" (its internal key stays "paper", so saved data is unchanged).

- Start Kalshi Bot.cmd: double-click to start the server (port 5173) and open the page in your browser; if it is already running it just opens the page. Close its window to stop the server. A "Kalshi Bot" shortcut to it is on the Desktop.

- Header shows only positions still open in their window (trades waiting for payout are left out). The page shows a loading screen, with nothing clickable, until every trader has loaded.

- BOTS LIVE > Chart has three layouts: One chart, Several charts (pick any coins, side by side), and Mega chart (every coin on one chart as % above/below its own target, with every trade marked).

- Started with Start Kalshi Bot (AUTO_EXIT=1): closing the last browser tab stops the server and closes its window (a reload does not); closing the window closes the tab, or the tab says the bot stopped and reloads when it is back. Each tab keeps one connection open: GET /api/page/live. While a real-money trader runs, the browser asks before the tab closes.

- Page title: no longer shows the edge; it shows the latest buy and who made it (e.g. "Sniper 2 bought ETH NO x4 @ 91c (REAL)").

- Start Kalshi Bot opens the browser only once every coin has loaded its observations (/api/env now reports ready); after 10 minutes it opens anyway.

- Slow clicks fixed: the ledger re-read and re-parsed each trader's whole trade log (up to 20,000 lines) on every trader tick, blocking the server for 100-800 ms about every second. The log is now parsed again only when the file changes, and the trade list is reused until something it depends on changes. Every button also shows a press at once and a spinner while the server answers (public/feedback.js).

- Tabs are now TRADERS, JOURNAL, HOW?. BOTS LIVE moved into each trader's tab ("Live: what it is thinking": Simple / Decision tree / Chart, plus that trader's Every decision log; it replaced Next orders). CHARTS was removed. LEDGER became "P&L and balances" at the top of TRADERS: every trader's cash, total and P&L, and a Show drop-down for Every trade / By market / By day (closed until picked).

- P&L and balances opens on a P&L graph (every trader's running profit/loss of settled trades, one line each, with environment and paper/real pickers); the "Balances and trades" switch shows the table and trade lists.

Real money trades exactly like paper: the same settings (including "only buy when profit is expected"), the same order limit, and the same stake sizes, taken from the same starting amount plus what its real trades made or lost, not from the Kalshi balance. Only when the real cash cannot pay for a buy is it cut to what the cash covers (the trade note says so).

TRADERS tab: the picked trader refreshes every 1.5 s (the other traders come from the header, so nothing is fetched twice), and panels are only redrawn when they changed. The Paper / Real money trades section has a LATEST ORDERS list with every order sent, filled or not, and why; the Attempts tab shows the same orders.

TRADERS tab layout: the trader picker with Stop all and Options next to it; the paper balance is set in the page header. The picked trader is on the left; on the right, What it is thinking or Every decision, only for that trader (the chart too). The Attempts tab is gone: every order is in LATEST ORDERS.

Chart view: the Mega chart shows the picked trader decision about every coin (right now, or at the moment under the mouse) and its orders and sales as markers. Several charts share one decision tree bar above them instead of a side panel on every chart.

Real money sends exactly the order paper would (same coin, side, size and limit), whatever the balance, and never waits on the account read. If Kalshi refuses it for insufficient balance, it is sent once more at the size the cash covers (every contract at the limit price plus the fee); with no cash at all, the refusal is written in the orders list.

ALREADY HOLDS IT means this trader itself already holds that market this window. Real copies of another trader's paper trade no longer count toward what the trader that sent them holds, and a stake smaller than one contract now says the account is too small instead of already holds it.

Traders run independently: each has its own trade log, P&L, positions, stop-loss, take-profit, journal and warning gate. Copy with real money now buys through the trader whose paper trade is copied (its log, its P&L, its stop-loss), not through Default. Resetting one trader's paper P&L only clears that trader's plan.

The header and tab bar stay at the top while scrolling. Every part of the TRADERS tab has a bar above it to close and reopen it (remembered in the browser); closing What it is thinking gives the trader the full width.

However the server is started (Start Kalshi Bot, npm start, node), it opens its own browser tab once every coin is loaded and stops when the last tab is closed; closing its window closes the tab. AUTO_EXIT=0 keeps it running without a tab, NO_BROWSER=1 stops it opening one. A tab that cannot close itself says the bot stopped and no longer reconnects by itself.

Options: Contracts = Whole contracts only (default) or Partial contracts (down to 0.01, like the Kalshi app). It applies to every trader, paper and real money alike. The option "Only buy when profit is expected" is removed and always off.

The shared About the traders box is gone: each trader tab starts with About this trader, explaining what that trader does (closable like the other parts).

Inside a trader tab nothing opens or closes any more: its About, clock and buttons, account, Paper / Real money trades (with LATEST ORDERS) and settings are always shown. Only P&L and balances can be closed.

The JOURNAL tab is gone: the journal now sits at the bottom of the HOW? tab (old links with ?tab=journal open HOW?).

Ctrl+C: Start Kalshi Bot opens the bot in a window of its own; Ctrl+C there stops the bot, the window closes at once (no Terminate batch job question) and the server tells its browser tabs, which close themselves. If the server vanishes without a word, the tab checks whether it still answers and closes within a couple of seconds.

Kalshi exchange shards: Kalshi keeps cash in separate shards and a crypto order can only use the cash on the crypto shard (2); API orders do not move cash there by themselves (the app does). The Account panel shows the cash on the crypto shard, warns when cash sits elsewhere, and has a Move cash to the crypto shard button (an intra-account transfer, only after you confirm). The cash retry is sized from the crypto shard cash.

Options: Move cash to Kalshi's crypto shard automatically (off by default). When on and Kalshi refuses a real order because the crypto shard is short of cash, the bot moves just the shortfall over from your shard with the most cash (inside your own account, one move at a time for all traders), waits until Kalshi shows it, and sends the same order again. The order note says what was moved.

New trader: Default Gambler (key gambler, files trades-gambler.jsonl, gambler-settings.json). It bets on the prediction like the Kalshi app: once per coin per window, the first moment the prediction is 60%+ sure of a side, with a stake that grows with confidence, buying at whatever sellers ask (3 cents of room for the price to move, never 99 cents or more). No profit-edge limit, dip wait, lessons, warning-sign rule or top-ups; its stop-loss starts off. The header positions list now scrolls instead of growing.

Default Gambler follows Default's lessons: a setup that keeps losing for Default is skipped, and a playbook rule can skip a bet or shrink it. Read only: its bets never change how Default's lessons are scored.

One bot tab at a time: when the bot is opened in a new tab, an older bot tab steps aside (closes itself, or says the bot is open in another tab and stops counting as open), so closing the tab you use always stops the bot. The bot window prints when a tab opens or closes.

Mac: double-click Start Kalshi Bot.command (needs Node 22.18+). First time: right-click > Open if macOS blocks it, and if it was copied from Windows run chmod +x "Start Kalshi Bot.command" once. Ctrl+C or closing the Terminal window stops the bot and closes its tab. .gitattributes keeps the .command file on Unix line endings.

Default Gambler is now an exact copy of Default (same prediction, checks, lessons read only, warning-sign rule, take-profit seeded from Default, stop-loss, top-ups) except the buy: instead of buying only contracts priced right, it bets big on its UP / DOWN call - up to twice Default per-market share (max 30%), a quarter of that at a lean and all of it from 80% sure - at any price up to 98 cents with 3 cents of room.

Closing the last bot tab now stops the bot (and closes its window) 3 seconds later instead of 8.

Header positions fill the left side column by column (three per column, down first, then right), scrolling sideways when there are more than fit.

Mac: when the bot stops (Ctrl+C, the tab closed, or it could not start), Start Kalshi Bot.command closes its own Terminal window instead of leaving [Process completed]. It asks Terminal (via osascript, detached so Terminal does not prompt) to close only the window on its own tty.

Amalgamation is removed (its trader, council, tests and every list it was in; its old files in data stay untouched). Header positions: grouped into one faint box per 15-minute window with that window's countdown in the top left; each position shows the trader, paper or real money, what it holds and what that cost, and ahead / behind (no sell-now price, no per-position timer). The Machine Learning button sits under DEMO / REAL.

Header position cards no longer say ahead / behind: a card is green while its contract is winning and red while it is losing (hover for how far the coin is from the target), and three fit in each column of a window box.

The paper starting balance is set in the trader tab, next to the FAKE MONEY / REAL MONEY buttons, instead of the header (it still applies to every trader's paper account).

Header positions: the POSITIONS title row is gone (each window box shows its count), so four positions fit per column.

Key dialog: choosing a key file connects and verifies at once (Key ID from the file, or from the file name; otherwise it connects as soon as the Key ID is typed). The paper starting balance is hidden while the picked trader runs on real money.

Each trader has a Journal tab next to What it is thinking / Every decision, showing only its own trades; the journal is gone from HOW?. Default Gambler keeps its own journal (data/learning-gambler.jsonl): every buy and, once its window settles, the same review Default gets; it is never read for lessons (the Gambler still follows Default's lessons, read only).

Header position colors now follow profit, not the coin vs the target: green while selling now (at the best bid) would make money after fees, red while it would lose; hover shows the sell price, the buy price and what selling now brings.

Journal: every entry has a Copy for Claude button that copies the whole entry (as written, plus its raw data as JSON) in one block, ready to paste into a chat.

P&L graph: by default (Trades: as in each trader's tab) each trader's line uses the same trades its tab's trades section shows (paper, or real money while it runs on it, or the Paper / Real money toggle), so totals and trade counts match; it redraws when the toggle changes.

### Shared paper balance / own real balance

- Paper: tick "Shared by all traders" next to the paper starting balance and every trader's paper trades draw on ONE paper account of that amount. Off (the default): each trader has its own paper account of that amount.
- Real money: type an amount in "Own real balance $" next to a trader's REAL MONEY button. That trader then sizes its bets from that amount plus what its own real trades made or lost, and never has more than that at work. "Share" (or an empty box) goes back to sharing the Kalshi account with the other real-money traders. Each trader keeps its own setting.

### Paper buys take the same steps (and the same time) as real ones

- A paper buy now goes through the same checks as a real order (price still under the limit, never buying the side opposite to what the trader holds), then "travels" as long as a real order does: the typical (median) time of your last 40 real orders, 350 ms until real orders have been timed (kept in order-latency.json).
- Halfway through that wait it is matched against a brand-new order book, what is for sale when a real order would reach Kalshi. It buys only what is still there at or under its limit, so it can come back partly filled or with nothing, like a real order.
- Every buy, paper or real, says how long the order took and how old the price was when it went out.

### The Looker

- A trader that bets on the turn: in the last 10 minutes of a window, when one side looks safe (70-97c) but the coin has started to snap back toward the line, it buys the cheap side (35c or less) with a small stake (1/2/3% of its account at Cautious/Balanced/Aggressive), held to the end (no stop-loss unless you switch one on).
- Signs of a turn: snapping back 1.5+ one-minute moves in the last 60 s; turning back 0.5+ in the last 30 s while other coins had run the same way; turning back 0.5+ in the last 30 s after a 1+ SD run its way.
- Each sign keeps a scorecard (looker.json) of every setup it fired on, bought or only watched: how often the window really turned against the win rate the cheap side's price needs. A sign is bet on only while it is more than 60% sure the turn pays (after 15+ setups) and stops below 30%. The scorecards start from the chart snapshots of every past buy of the other traders.
- Its own journal (lookerjournal.json), P&L line and trades file (trades-looker.jsonl).

### P&L right after the close

- When a window closes, every trader's P&L settles its trades from the bot's own copy of the price feed within a few seconds (marked "estimated"), when the result is clear. Kalshi's official result replaces it when it is published. Too close to call: it waits for Kalshi.

### How each trader learns from its bets (insights-<trader>.json, the "How it learns" panel)

- From the other traders: every buy records what each other trader thought of the same market at that moment (would buy it too, would bet the other side, or refused it and at which check). A refusal that has clearly been saving money on THIS trader's bets (12+ of them, under 60% of them, t > 1.5) is borrowed: it no longer buys what that trader refuses for that reason. A borrowed check keeps being scored on the bets it blocks and is dropped if they would have paid. History seeds it from what the other traders bought in the same windows.
- From the bets it refused: every market one of its checks refused is scored as if bought. A check that keeps refusing winners is loosened where it has a setting (the Snipers' required chance and distance).
- Its own model: a small logistic model of its own settled bets. It vetoes a bet only when it predicts better than a flat win rate AND the bets it would have skipped lost money, both on bets it was not fitted on.
- When to enter: replays waiting 30/60/120 s on the chart of each past buy; where waiting clearly paid, a new setup must hold that long first.
- How much to bet: the stake at each confidence level follows its record there (x0.25 to x1.5, a short record barely moves it).
- The Looker keeps its own sign scorecards instead.
