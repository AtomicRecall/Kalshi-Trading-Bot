# Network API (read-only)

The bot shares what it is doing with any device on your network: your phone, a tablet, another computer, a smart display or your own script. You get your balances, P&L, open positions, the current 15-minute window and every coin's price and prediction, all as JSON.

**It can only be read.** Nothing on it can trade, start or stop a trader, change a setting or touch your Kalshi API key. It only answers `GET` requests. The bot's own page and controls stay on this computer only (`http://localhost:5173`).

---

## Quick start

1. Start the bot as usual (**Start Kalshi Bot**).
2. Its window prints the address to use, for example:

   ```
   Network API (read-only): http://192.168.8.240:5174/api/status  (see PUBLIC-API.md)
   ```

3. On any device on the **same Wi-Fi / network**, open that address in a browser. You get everything as JSON.

**The first time**, Windows may ask whether to let Node.js use the network. Tick **Private networks** only (home Wi-Fi), not Public, and click **Allow**. If you missed the prompt, allow Node.js under *Windows Security → Firewall & network protection → Allow an app through firewall*.

**Finding the address yourself:** it is this computer's local IP address plus port `5174`. Run `ipconfig` in PowerShell and use the **IPv4 Address** of your Wi-Fi or Ethernet adapter (usually `192.168.x.x` or `10.x.x.x`).

---

## Settings

These are environment variables, read when the bot starts. The easiest place is `Start Kalshi Bot.cmd`: right under its line `if "%PORT%"=="" set PORT=5173`, add for example `set PUBLIC_CODE=1234`, then start the bot again.

| Setting | Default | What it does |
|---|---|---|
| `PUBLIC_PORT` | `5174` | The port the network API listens on. |
| `PUBLIC_CODE` | *(none)* | An access code. When set, every request needs `?code=YOUR_CODE` at the end of the address (or the header `x-access-code: YOUR_CODE`). Use it on shared or guest Wi-Fi. |
| `PUBLIC_HOST` | `0.0.0.0` (every network) | `127.0.0.1` keeps it on this computer only. |
| `PUBLIC_API` | `1` (on) | `0` turns the network API off completely. |

With an access code, an address looks like `http://192.168.8.240:5174/api/status?code=1234`.

---

## How to read the answers

- **Everything is JSON.** Every answer starts with `time` (when it was answered) and `env` (`"real"` for kalshi.com, `"demo"` for demo.kalshi.co).
- **Times** are ISO 8601 in UTC, e.g. `"2026-12-05T21:30:00.000Z"` (21:30 UTC = 4:30 PM Eastern). Fields ending in `Ms` are the same moment in milliseconds since 1970, handy for code.
- **Money** is in US dollars (`...Usd`), rounded to the cent. P&L is **after Kalshi's fees**.
- **Contract prices** are in cents (`...Cents`): a contract pays $1 (100¢) if it wins.
- **Percentages** are 0–100 (`...Pct`).
- **`money`** says which money a trader or trade uses: `"paper"` (practice money) or `"real"`.
- **YES / NO:** YES wins if the coin ends the 15-minute window **above** the target price; NO wins if it ends below.
- **Traders** are referred to by their key:

  | key | name |
  |---|---|
  | `paper` | Default |
  | `sniper` | Sniper |
  | `sniper2` | Sniper 2 |
  | `spicy` | Spicy Sniper |
  | `gambler` | Default Gambler |
  | `looker` | The Looker |

- **Coins** are referred to by their symbol: `BTC`, `ETH`, `SOL`, `XRP`, `ZEC`, `NEAR`, `DOGE`, `BNB`, `HYPE`.
- **A value can be `null`** when it is not known yet, e.g. a coin's target in the first seconds of a window, or a sell price while nobody is bidding.

---

## All endpoints at a glance

| Endpoint | What you get |
|---|---|
| [`GET /`](#get-) | The list of endpoints. |
| [`GET /api/status`](#get-apistatus) | **Everything at once**: the window, overall P&L, every trader, every position, every coin. |
| [`GET /api/window`](#get-apiwindow) | The current 15-minute window: when it closes, seconds left, trades bought in it. |
| [`GET /api/pnl`](#get-apipnl) | Overall P&L of every trader added up, plus each trader's share. |
| [`GET /api/traders`](#get-apitraders) | Every trader: on/off, balance, starting amount, P&L. |
| [`GET /api/traders/{key}`](#get-apitraderskey) | One trader, with its positions and its last 10 results. |
| [`GET /api/positions`](#get-apipositions) | Every open position, and finished ones waiting for their payout. |
| [`GET /api/coins`](#get-apicoins) | Every coin: price, target, the model's call, the market's prices. |
| [`GET /api/coins/{symbol}`](#get-apicoinssymbol) | One coin, with the model's predicted path to the close. |
| [`GET /api/trades/recent`](#get-apitradesrecent) | The latest finished trades, newest first. |
| [`GET /api/health`](#get-apihealth) | Is the bot up, and are its price feeds live. |

---

## `GET /`

The list of every endpoint with a one-line description. (`/api` gives the same.)

```json
{
  "time": "2026-12-05T21:14:31.248Z",
  "env": "real",
  "about": "Kalshi Trading Bot, read-only network API. Every endpoint answers GET with JSON.",
  "endpoints": [
    { "path": "/api/status", "what": "Everything at once: the window, the overall P&L, every trader, every open position and every coin." },
    { "path": "/api/window", "what": "The 15-minute window running now: when it opened and closes, seconds left, and the trades bought in it." }
  ]
}
```

*(The real list has all of them.)*

---

## `GET /api/status`

**Everything in one call.** Ideal for a dashboard that refreshes every few seconds. It contains exactly the same pieces as the endpoints below, so see those for what each field means:

```json
{
  "time": "2026-12-05T21:16:21.436Z",
  "env": "real",
  "window":    { ... },   // as in /api/window (without its trades)
  "pnl":       { ... },   // as in /api/pnl
  "traders":   [ ... ],   // as in /api/traders
  "positions": { ... },   // as in /api/positions
  "coins":     [ ... ]    // as in /api/coins (without the predicted path)
}
```

---

## `GET /api/window`

The 15-minute window running right now. Every coin's Kalshi market opens and closes together, at :00, :15, :30 and :45 past the hour.

```json
{
  "time": "2026-12-05T21:16:21.436Z",
  "env": "real",
  "window": {
    "openedAt": "2026-12-05T21:15:00.000Z",
    "closesAt": "2026-12-05T21:30:00.000Z",
    "openedAtMs": 1796505300000,
    "closesAtMs": 1796506200000,
    "secondsLeft": 819,
    "elapsedPct": 9
  },
  "trades": [
    {
      "at": "2026-12-05T21:22:41.000Z",
      "trader": "looker",
      "traderName": "The Looker",
      "money": "paper",
      "coin": "ETH",
      "ticker": "KXETH15M-26DEC051630-30",
      "side": "NO",
      "contracts": 30,
      "avgPriceCents": 22,
      "costUsd": 6.71,
      "status": "open",
      "sold": false,
      "pnlUsd": null
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `window.openedAt` / `closesAt` | When this window started and when it ends (and the trades in it are decided). |
| `window.secondsLeft` | Seconds until it closes. |
| `window.elapsedPct` | How much of the window has gone, 0–100. |
| `trades` | Every trade any trader bought in this window, newest first (empty when none). |
| `trades[].status` | `"open"` (window still running), `"pending"` (window closed, waiting for Kalshi's result), `"won"` or `"lost"`. |
| `trades[].sold` | `true` if it was sold before the close (take-profit, stop-loss). |
| `trades[].pnlUsd` | Its profit or loss after fees, once decided; `null` before. |
| `trades[].costUsd` | What it cost, fees included. |

---

## `GET /api/pnl`

Every trader's P&L added up: the same figure as **Overall, all traders** in the page header. Each trader counts in the money it trades with right now: its real-money trades while it runs on real money, its paper trades otherwise. Only finished (settled or sold) trades count.

```json
{
  "time": "2026-12-05T21:16:21.438Z",
  "env": "real",
  "pnl": {
    "direction": "DOWN",
    "totalUsd": -3.22,
    "paperUsd": -3.22,
    "realUsd": 0,
    "todayUsd": 0,
    "trades": 129,
    "wins": 119,
    "losses": 10,
    "winRate": 92.2,
    "byTrader": [
      { "key": "paper", "name": "Default", "money": "paper", "pnlUsd": 1.1, "todayUsd": 0, "trades": 6 },
      { "key": "sniper2", "name": "Sniper 2", "money": "paper", "pnlUsd": -4.56, "todayUsd": 0, "trades": 76 }
    ]
  }
}
```

| Field | Meaning |
|---|---|
| `direction` | `"UP"`, `"DOWN"` or `"EVEN"`: the overall result in one word. |
| `totalUsd` | Total P&L of every trader, after fees. |
| `paperUsd` / `realUsd` | The part from paper traders / from real-money traders. |
| `todayUsd` | P&L of trades whose window closed today (US Eastern day). |
| `trades`, `wins`, `losses` | Finished trades counted, and how many won or lost. |
| `winRate` | Percent of finished trades that won (`null` with no trades). |
| `byTrader` | Each trader's own share of the total. |

P&L counts from each trader's last **P&L reset** (the reset buttons on the page), like the page does.

---

## `GET /api/traders`

Every trader, in the order of the page's tabs.

```json
{
  "time": "2026-12-05T21:16:21.449Z",
  "env": "real",
  "traders": [
    {
      "key": "sniper2",
      "name": "Sniper 2",
      "mode": "off",
      "running": false,
      "money": "paper",
      "balance": {
        "cashUsd": 5.44,
        "totalUsd": 5.44,
        "startedWithUsd": 10,
        "atWorkUsd": 0,
        "changeUsd": -4.56,
        "changePct": -45.6
      },
      "pnl": { "pnlUsd": -4.56, "trades": 76, "wins": 69, "losses": 7, "winRate": 90.8, "open": 0, "waiting": 0, "todayUsd": 0, "todayTrades": 0 },
      "paper": { "pnlUsd": -4.56, "trades": 76, "wins": 69, "losses": 7, "winRate": 90.8, "open": 0, "waiting": 0 },
      "real": { "pnlUsd": 0, "trades": 0, "wins": 0, "losses": 0, "winRate": null, "open": 0, "waiting": 0 },
      "openPositions": 0
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `mode` | `"off"`, `"paper"` (trading practice money) or `"live"` (trading real money). |
| `running` | `true` while it is trading (paper or real). |
| `money` | Which money its balance and `pnl` are about: `"real"` while it runs on real money, `"paper"` otherwise. |
| `balance.cashUsd` | Money free to spend now. |
| `balance.totalUsd` | Cash plus what is at work in open positions. |
| `balance.startedWithUsd` | The amount it started with (the paper starting balance you set, or a real-money trader's own balance). `null` when it trades the whole real Kalshi account. |
| `balance.atWorkUsd` | Money in positions that are not decided yet. |
| `balance.changeUsd` / `changePct` | Total now minus what it started with, in dollars and percent. |
| `balance` | `null` while the trader has no account (e.g. real money without a key). |
| `pnl` | Its finished trades in its current money: P&L, counts, win rate, plus `open` (still running) and `waiting` (waiting for the payout), and today's figures. |
| `paper` / `real` | The same figures for its paper trades and for its real-money trades, whatever it runs on now. |
| `openPositions` | How many positions it holds in the running window. |

---

## `GET /api/traders/{key}`

One trader: everything from `/api/traders`, plus its positions and its last 10 finished trades. `{key}` is `paper`, `sniper`, `sniper2`, `spicy`, `gambler` or `looker`.

Example: `GET /api/traders/looker`

```json
{
  "time": "2026-12-05T21:16:21.449Z",
  "env": "real",
  "trader": {
    "key": "looker",
    "name": "The Looker",
    "mode": "paper",
    "running": true,
    "money": "paper",
    "balance": { "cashUsd": 1012.3, "totalUsd": 1020.8, "startedWithUsd": 1000, "atWorkUsd": 8.5, "changeUsd": 20.8, "changePct": 2.1 },
    "pnl": { "pnlUsd": 20.8, "trades": 14, "wins": 9, "losses": 5, "winRate": 64.3, "open": 1, "waiting": 0, "todayUsd": 6.1, "todayTrades": 4 },
    "paper": { "...": "same shape as pnl" },
    "real": { "...": "same shape as pnl" },
    "openPositions": 1,
    "positions": { "open": [ "...as in /api/positions..." ], "waiting": [], "openCount": 1, "waitingCount": 0 },
    "recentTrades": [ "...as in /api/trades/recent..." ]
  }
}
```

An unknown key gives **404**: `{ "error": "No trader called zzz. Traders: paper, sniper, sniper2, spicy, gambler, looker." }`

---

## `GET /api/positions`

Every position still open in the running window, and every finished one still waiting for Kalshi's payout.

Add `?trader=key` for one trader only, e.g. `/api/positions?trader=sniper`.

```json
{
  "time": "2026-12-05T21:22:50.000Z",
  "env": "real",
  "window": { "...": "as in /api/window" },
  "positions": {
    "open": [
      {
        "trader": "paper",
        "traderName": "Default",
        "money": "paper",
        "coin": "BTC",
        "ticker": "KXBTC15M-26DEC051630-30",
        "side": "YES",
        "contracts": 12,
        "avgPriceCents": 62,
        "costUsd": 7.44,
        "closesAt": "2026-12-05T21:30:00.000Z",
        "secondsLeft": 430,
        "sellPriceNowCents": 71,
        "ifSoldNowUsd": 1.06,
        "winningNow": true
      }
    ],
    "waiting": [
      {
        "trader": "sniper2",
        "traderName": "Sniper 2",
        "money": "paper",
        "coin": "XRP",
        "ticker": "KXXRP15M-26DEC051615-15",
        "side": "NO",
        "contracts": 2.07,
        "avgPriceCents": 96,
        "costUsd": 1.99,
        "closedAt": "2026-12-05T21:15:00.000Z",
        "expectedPnlUsd": 0.06,
        "expectedToWin": true
      }
    ],
    "openCount": 1,
    "waitingCount": 1
  }
}
```

**Open positions (`open`):**

| Field | Meaning |
|---|---|
| `side` | `"YES"` (wins if the coin ends above the target) or `"NO"` (wins if below). |
| `contracts` | How many contracts it holds (can be fractional on paper). |
| `avgPriceCents` | The average price paid per contract. |
| `costUsd` | What it paid in all. |
| `closesAt` / `secondsLeft` | When its window closes and it is decided. |
| `sellPriceNowCents` | What one contract sells for right now (the best bid); `null` when nobody is bidding. |
| `ifSoldNowUsd` | Profit or loss if it were sold right now, after fees. |
| `winningNow` | `true` if selling now would make money, `false` if it would lose; `null` when unknown. This matches the green / red colour of positions on the page. |

**Waiting for payout (`waiting`):** the window has closed and Kalshi has not published the result yet.

| Field | Meaning |
|---|---|
| `closedAt` | When its window closed. |
| `expectedPnlUsd` | What the bot's own price feed says it made or lost (Kalshi's official result replaces it once published); `null` if unknown. |
| `expectedToWin` | `true` / `false` by the bot's own reading; `null` if unknown. |

---

## `GET /api/coins`

Every coin the bot follows: its price, this window's target, the model's call and the Kalshi market's prices.

```json
{
  "time": "2026-12-05T21:17:13.000Z",
  "env": "real",
  "window": { "...": "as in /api/window" },
  "coins": [
    {
      "symbol": "BTC",
      "name": "Bitcoin",
      "ready": true,
      "feed": "live",
      "price": 43275.40417,
      "priceAt": "2026-12-05T21:17:13.000Z",
      "target": 43311.76457,
      "targetOfficial": 43347.43,
      "aboveTarget": false,
      "distanceFromTarget": -36.3604,
      "distanceFromTargetPct": -0.084,
      "model": {
        "chanceUpPct": 40.1,
        "chanceDownPct": 59.9,
        "bestBuy": "YES",
        "lean": "UP",
        "headline": "UP / YES"
      },
      "market": {
        "ticker": "KXBTC15M-26DEC051630-30",
        "opensAt": "2026-12-05T21:15:00Z",
        "closesAt": "2026-12-05T21:30:00Z",
        "yesBidCents": 34,
        "yesAskCents": 35,
        "noBidCents": 65,
        "noAskCents": 66,
        "impliedYesPct": 34.5
      }
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `ready` | `false` while the bot is still loading this coin. |
| `feed` | The price feed: `"live"`, `"connecting"`, `"stale"` (no new prices for a while) or `"disconnected"`. |
| `price` / `priceAt` | The latest price in US dollars, and when it was seen. |
| `target` | The price this window is decided against, on the bot's own price feed (the line on the charts). |
| `targetOfficial` | Kalshi's own published target for the market. |
| `aboveTarget` | `true` if the price is above the target right now (YES is ahead). |
| `distanceFromTarget` / `...Pct` | How far above (+) or below (−) the target it is, in dollars and percent. |
| `model.chanceUpPct` / `chanceDownPct` | The model's chance the coin ends **above** / **below** the target. |
| `model.bestBuy` | The side the model thinks is worth buying **at today's prices**: `"YES"`, `"NO"` or `null` (nothing worth it). It can be the *less likely* side when the market sells it cheap (above: a 40% chance bought at 35¢). |
| `model.lean` | `"UP"` (best buy YES) or `"DOWN"` (best buy NO); `null` when it has no answer. |
| `model` | `null` when the model has no call yet (just started, or no market). |
| `market.ticker` | Kalshi's market for this coin and window. |
| `market.yesBidCents` / `yesAskCents` | What you could sell / buy a YES contract for right now. Same for NO. |
| `market.impliedYesPct` | The market's own chance for YES, read from its prices. |
| `market` | `null` between windows or while loading. |

---

## `GET /api/coins/{symbol}`

One coin: everything from `/api/coins`, plus the model's **predicted path** to the close: the same lines the charts and the wallpaper show. `{symbol}` is case-insensitive (`btc` works).

Example: `GET /api/coins/ETH`

```json
{
  "time": "2026-12-05T21:17:07.000Z",
  "env": "real",
  "window": { "...": "as in /api/window" },
  "coin": {
    "symbol": "ETH",
    "...": "same fields as in /api/coins",
    "prediction": {
      "issuedAt": "2026-12-05T21:17:07.000Z",
      "points": [
        { "at": "2026-12-05T21:17:07.000Z", "median": 1328.013667, "low": 1328.013667, "high": 1328.013667, "extremeLow": 1328.013667, "extremeHigh": 1328.013667 },
        { "at": "2026-12-05T21:17:12.000Z", "median": 1327.929871, "low": 1327.862863, "high": 1328.038643, "extremeLow": 1327.757015, "extremeHigh": 1328.195273 }
      ]
    }
  }
}
```

| Field | Meaning |
|---|---|
| `prediction.issuedAt` | When the prediction was made (it is refreshed every few seconds). |
| `prediction.points` | One point every few seconds from now until the window closes (usually 100–180 points). |
| `points[].median` | The most typical price at that moment (the dashed blue line). |
| `points[].low` / `high` | The middle half of likely prices (the dotted blue lines): half of similar past moves ended between them. |
| `points[].extremeLow` / `extremeHigh` | The wild edges (the red dashed lines): at most about 1 in 20 similar moves ended below the low edge, and 1 in 20 above the high edge. |

When there is no prediction yet, `points` is empty and a `note` says why (e.g. `"no prediction yet"`).

An unknown coin gives **404**: `{ "error": "No coin called ZZZ. Coins: BTC, ETH, SOL, XRP, ZEC, NEAR, DOGE, BNB, HYPE." }`

---

## `GET /api/trades/recent`

The latest finished trades of every trader, newest first.

| Option | Meaning |
|---|---|
| `?limit=N` | How many (1–200, default 20). |
| `?trader=key` | One trader only. |

Example: `GET /api/trades/recent?limit=2`

```json
{
  "time": "2026-12-05T21:16:21.459Z",
  "env": "real",
  "trades": [
    {
      "closedAt": "2026-11-28T01:45:00.000Z",
      "trader": "sniper2",
      "traderName": "Sniper 2",
      "money": "paper",
      "coin": "BNB",
      "ticker": "KXBNB15M-26NOV272045-45",
      "side": "YES",
      "contracts": 1.13,
      "avgPriceCents": 93,
      "costUsd": 1.06,
      "result": "WON",
      "pnlUsd": 0.07,
      "sold": false,
      "estimated": false
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `closedAt` | When its window closed. |
| `result` | `"WON"` or `"LOST"`. |
| `pnlUsd` | What it made or lost, after fees. |
| `sold` | `true` if it was sold before the close (take-profit, stop-loss); `pnlUsd` is then what the sale made. |
| `estimated` | `true` while the result comes from the bot's own price feed, before Kalshi publishes the official one (which then replaces it). |

---

## `GET /api/health`

A quick "is it alive" check, e.g. for a status light.

```json
{
  "time": "2026-12-05T21:16:21.461Z",
  "env": "real",
  "ok": true,
  "uptimeSec": 20,
  "feedsLive": 9,
  "feedsTotal": 9
}
```

| Field | Meaning |
|---|---|
| `ok` | Always `true` when the bot answers (no answer at all means it is not running). |
| `uptimeSec` | Seconds since the bot (re)started. |
| `feedsLive` / `feedsTotal` | How many coins' price feeds are live, out of all of them. Fewer than all usually means Kalshi is having a hiccup; the bot reconnects by itself. |

---

## Errors

Errors are JSON too, with an `error` message in plain words.

| Status | When |
|---|---|
| `401` | An access code is set (`PUBLIC_CODE`) and the request did not give the right one. |
| `404` | Unknown endpoint, trader or coin. |
| `405` | Anything but `GET` (e.g. `POST`): the API is read-only. |
| `500` | The bot could not answer right then (try again in a moment). |
| *no answer* | The bot is not running, or the firewall blocks the port (see Quick start). |

---

## Using it

Replace `192.168.8.240` with your computer's address.

**In a browser:** just open `http://192.168.8.240:5174/api/status`.

**PowerShell:**

```powershell
Invoke-RestMethod http://192.168.8.240:5174/api/pnl
```

**curl:**

```bash
curl http://192.168.8.240:5174/api/window
```

**JavaScript** (a web page on another device can call it directly: it allows any origin):

```js
const s = await fetch("http://192.168.8.240:5174/api/status").then((r) => r.json());
console.log(`${s.window.secondsLeft}s left · overall ${s.pnl.direction} $${s.pnl.totalUsd}`);
```

**Python:**

```python
import requests
s = requests.get("http://192.168.8.240:5174/api/status").json()
for t in s["traders"]:
    print(t["name"], t["mode"], t["balance"] and t["balance"]["cashUsd"])
```

**How often to ask:** prices update about every second and balances every few seconds. Asking every 2–5 seconds is plenty.

---

## Good to know

- **Same network only.** Devices must be on the same Wi-Fi / network as the computer running the bot. It is not reachable from the internet (your router keeps it inside), unless you forward the port yourself, which you should not.
- **Anyone on your network can read it** (balances, positions) unless you set `PUBLIC_CODE`. They still cannot change anything.
- **It does not keep the bot running.** Closing the bot's own browser tab still stops the bot, and then the API stops answering too. Devices reading the API do not count as an open tab.
- **It follows the DEMO / REAL switch**: `env` says which one it is reporting.
