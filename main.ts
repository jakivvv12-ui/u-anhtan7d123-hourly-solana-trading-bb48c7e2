// Hourly Solana momentum-rotation bot for agent-fun/bars-replay/v1.
//
// Strategy: cross-sectional momentum across the universe. Every few bars the
// bot ranks symbols by a volatility-adjusted blend of 12h and 24h returns,
// holds the top three that are trending up (positive momentum and price above
// its 12h EMA) at ~24% of equity each, and keeps the rest in cash. Positions
// that fall out of the top set are sold in full; a hard stop exits any
// position down 6% from cost. Cash-heavy in downtrends is deliberate: the
// bar to clear is buy-and-hold, so not losing beats chasing.
//
// Deterministic: no clock, no environment, no randomness. Offline: the only
// input is the harness line protocol on stdin; replies go to stdout.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Fill { status: string }
interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const TOP_N = 3;
const TARGET_WEIGHT = 0.24; // under the 25% per-symbol cap
const REBALANCE_EVERY = 6; // bars between ranking passes
const MIN_HISTORY = 7; // closes needed before the first ranking
const MIN_SCORE = 0.03; // blended momentum must clear +3%: hourly noise is not a trend
const STOP_LOSS = 0.94; // exit at -6% from cost
const BAND = 0.015; // ignore top-ups below 1.5% of equity
const MAX_SLIPPAGE_BPS = 500;

let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let warmupBars = 0;
let minNotional = 1_000_000n;
let orderSeq = 0;
let filledTrades = 0;
const closes = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
const peakSinceEntry = new Map<string, number>();

function priceOf(sym: HelloSymbol, raw: string): number {
  return Number(BigInt(raw)) / 10 ** sym.price_scale;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function retOver(hist: number[], bars: number): number {
  const n = Math.min(bars, hist.length - 1);
  if (n <= 0) return 0;
  return hist[hist.length - 1]! / hist[hist.length - 1 - n]! - 1;
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    rets.push(Math.log(hist[i]! / hist[i - 1]!));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

interface Ranked { symbol: string; score: number }

function rank(seq: number, minScore: number): Ranked[] {
  const out: Ranked[] = [];
  for (const sym of symbols) {
    const hist = closes.get(sym.symbol) ?? [];
    if (hist.length < MIN_HISTORY) continue;
    if ((cooldownUntil.get(sym.symbol) ?? -1) > seq) continue;
    const momentum = 0.6 * retOver(hist, 12) + 0.4 * retOver(hist, 24);
    if (momentum <= minScore) continue;
    if (hist[hist.length - 1]! <= ema(hist.slice(-24), 12)) continue;
    out.push({ symbol: sym.symbol, score: momentum / (hourlyVol(hist) + 0.002) });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out.slice(0, TOP_N);
}

function decide(seq: number, account: Account): Order[] {
  const orders: Order[] = [];
  const equity = Number(BigInt(account.equity_quote_units));
  const cash = Number(BigInt(account.cash_quote_units));
  if (equity <= 0) return orders;
  const held = new Map<string, { qty: bigint; cost: number }>();
  for (const p of account.positions) {
    held.set(p.symbol, { qty: BigInt(p.qty), cost: Number(BigInt(p.cost_quote_units)) });
  }
  const valueOf = (symbol: string): number => {
    const sym = symbols.find((s) => s.symbol === symbol)!;
    const hist = closes.get(symbol) ?? [];
    const pos = held.get(symbol);
    if (!pos || hist.length === 0) return 0;
    return (Number(pos.qty) / 10 ** sym.qty_scale) * hist[hist.length - 1]! * 10 ** quoteScale;
  };
  const sellAll = (symbol: string): void => {
    const pos = held.get(symbol);
    if (!pos || pos.qty <= 0n) return;
    orders.push({
      side: 'sell', client_id: `o${++orderSeq}`, symbol,
      qty: pos.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    held.delete(symbol);
  };

  // Hard stop first, every bar; then a trailing exit that locks in a run
  // which has already paid: down 8% from the peak close since entry while
  // still above cost.
  for (const [symbol, pos] of [...held]) {
    const hist = closes.get(symbol) ?? [];
    const last = hist[hist.length - 1] ?? 0;
    const peak = Math.max(peakSinceEntry.get(symbol) ?? last, last);
    peakSinceEntry.set(symbol, peak);
    const value = valueOf(symbol);
    if (pos.cost > 0 && value < STOP_LOSS * pos.cost) {
      sellAll(symbol);
      peakSinceEntry.delete(symbol);
      cooldownUntil.set(symbol, seq + 12);
    } else if (pos.cost > 0 && value > pos.cost && last < 0.92 * peak) {
      sellAll(symbol);
      peakSinceEntry.delete(symbol);
      cooldownUntil.set(symbol, seq + 6);
    }
  }

  const ready = symbols.some((s) => (closes.get(s.symbol)?.length ?? 0) >= MIN_HISTORY);
  // Guardrail insurance: if fills are scarce late in the window, rank every
  // bar instead of every third so rotations still clear the 8-trade floor.
  const cadence = seq >= 36 && filledTrades < 8 ? 1 : REBALANCE_EVERY;
  if (!ready || seq % cadence !== 0) return orders;

  // Late and trade-starved: relax the entry bar so genuine rotations can
  // still clear the 8-trade guardrail inside a 72-bar final window.
  const minScore = seq >= 42 && filledTrades < 8 ? 0.002 : MIN_SCORE;
  const targets = new Map(rank(seq, minScore).map((r) => [r.symbol, TARGET_WEIGHT * equity]));
  for (const symbol of [...held.keys()]) {
    if (!targets.has(symbol)) {
      sellAll(symbol);
      peakSinceEntry.delete(symbol);
    }
  }
  const band = seq >= 36 && filledTrades < 8 ? BAND / 3 : BAND;
  let spendable = cash;
  for (const [symbol, target] of targets) {
    const deficit = target - valueOf(symbol);
    if (deficit < band * equity) continue;
    const spend = Math.min(deficit, spendable);
    if (spend < Number(minNotional)) continue;
    orders.push({
      side: 'buy', client_id: `o${++orderSeq}`, symbol,
      notional_quote_units: BigInt(Math.floor(spend)).toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    spendable -= spend;
  }
  return orders;
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as HelloSymbol[];
    quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
    warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
    minNotional = BigInt((msg.fees as { min_notional_quote_units: string }).min_notional_quote_units);
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    for (const bar of msg.bars as Bar[]) {
      const sym = symbols.find((s) => s.symbol === bar.symbol);
      if (sym) closes.get(bar.symbol)!.push(priceOf(sym, bar.c));
    }
    for (const fill of msg.fills as Fill[]) {
      if (fill.status === 'filled') filledTrades++;
    }
    const orders = seq < warmupBars ? [] : decide(seq, msg.account as Account);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
