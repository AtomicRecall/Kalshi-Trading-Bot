/**
 * Each trader's decision tree: the checks a market goes through, in order, before that trader buys it. Every plan row says at which step it stopped
 * (PlanRow.step), so the BOTS tab can draw the path live: the steps before it passed, that step said no (with the reason), and "buy" means it got
 * through them all. The first five steps are shared by every trader.
 */
export interface TreeStep {
  id: string;
  label: string;
}

const COMMON: TreeStep[] = [
  { id: "data", label: "Market data ready" },
  { id: "clock", label: "This 15-minute window's market" },
  { id: "dip", label: "Price settled after a sudden move" },
  { id: "done", label: "Not already sold out of this window" },
  { id: "book", label: "Fresh order book" },
];
const TAIL: TreeStep[] = [
  { id: "cash", label: "Cash and room in the account" },
  { id: "profit", label: "Profit left after Kalshi's fee" },
  { id: "gate", label: "Warning-sign rule allows it" },
  { id: "buy", label: "BUY" },
];
const SNIPER: TreeStep[] = [
  ...COMMON,
  { id: "time", label: "In the last 5 minutes" },
  { id: "holding", label: "Not already holding this window" },
  { id: "graph", label: "Projected graph available" },
  { id: "lines", label: "Every projection line on one side" },
  { id: "agree", label: "Lines agree with the prediction" },
  { id: "price", label: "Price in its band (80-99¢)" },
  { id: "obvious", label: "Far enough from the line for the time left" },
  { id: "sure", label: "Model sure enough for the time left" },
  ...TAIL,
];

export const TREES: Record<string, TreeStep[]> = {
  // Default Gambler: Default's checks, with the buy steps of a bet on the call (any price under 99¢)
  get gambler(): TreeStep[] {
    return TREES.paper.map((s) => (s.id === "edge" ? { ...s, label: "Stake for the bet (any price under 99¢)" } : s.id === "size" ? { ...s, label: "Bet can be filled under 99¢" } : s.id === "buy" ? { ...s, label: "BET" } : s));
  },
  paper: [
    ...COMMON,
    { id: "call", label: "Prediction clear of 50/50" },
    { id: "side", label: "Price on the predicted side (unless super sure)" },
    { id: "edge", label: "Expected profit and room in this market" },
    { id: "lessons", label: "Learned lessons allow it" },
    { id: "gate", label: "Warning-sign rule allows it" },
    { id: "size", label: "Order can be sized from the book" },
    { id: "cash", label: "Account limit and cash" },
    { id: "fresh", label: "A fresh setup (not one already there when switched on)" },
    { id: "buy", label: "BUY" },
  ],
  sniper: SNIPER,
  spicy: SNIPER.map((s) => (s.id === "sure" ? { ...s, label: "Model sure enough (95% is enough)" } : s)),
  // The Looker: one side looks safe, but the coin has started to turn back: it bets on the turn (looker.ts)
  looker: [
    ...COMMON,
    { id: "time", label: "In the last 10 minutes" },
    { id: "holding", label: "Not already holding this window" },
    { id: "favorite", label: "One side looks safe (70-97¢)" },
    { id: "price", label: "The other side is cheap (35¢ or less)" },
    { id: "chart", label: "Chart history to measure a turn" },
    { id: "look", label: "A sign of a turn" },
    { id: "record", label: "Betting that sign has been paying" },
    ...TAIL,
  ],
  sniper2: [
    ...COMMON,
    { id: "time", label: "Under 2 minutes left" },
    { id: "holding", label: "Not already holding this window" },
    { id: "reach", label: "A contract has reached 85¢" },
    { id: "line", label: "Price on that side of the line" },
    { id: "sure", label: "Model above its learned threshold" },
    ...TAIL,
  ]
};
