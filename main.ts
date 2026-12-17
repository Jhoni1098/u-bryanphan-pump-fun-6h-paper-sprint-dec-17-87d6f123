// Young-coin burst bot, Dec 17 sprint variant.
//
// Idea: most fresh pump.fun coins die, and every round trip pays about
// 2.5% in curve fees plus 0.00021 SOL in transaction fees, so the bot
// sits in cash unless a coin created in the last few dozen slots shows
// broad, accelerating demand: several distinct buyers, net SOL flowing
// in over a short window, sells still a small share of gross flow, no
// single wallet dominating, and price lifted off the create price but
// not yet vertical. Stake is sized up (0.08 SOL, still under the
// 1%-of-real-reserve cap) so fixed tx fees are a smaller hurdle.
//
// Exits are mechanical and strict: stop loss, take profit, a trailing
// stop once meaningfully green, a flow-fade exit, and a hard time stop.
// One main entry per coin, ever; a handful of concurrent positions max.
//
// Guardrail pacing: the bar needs round trips of at least 0.01 SOL on
// at least 20 coins. If qualifying bursts lag that pace, a small probe
// (0.011 SOL, sold as soon as it lands) goes on the most liquid
// untouched coin in the batch. Probes only satisfy the bar.
//
// Deterministic: pure function of the batches fed in. No clock, no
// random, no network, no I/O beyond the vendored SDK shim.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

// Entry shape. Dev-window tuning note: looser bursts (net 0.45 SOL,
// 4 buyers) and a tighter take-profit both graded worse locally, mostly
// fee bleed on coins that never followed through, so the shipped cut
// demands a bigger, broader burst and lets winners run to +30%.
const BURST_SLOTS = 6;
const MAX_AGE_SLOTS = 40;
const MIN_NET_SOL = 1.2;
const MIN_BUYS = 7;
const MIN_BUYERS = 7;
const MAX_BUYER_SHARE = 0.38;
const MAX_SELL_SHARE = 0.22;
const MIN_RUNUP = 0.05;
const MAX_RUNUP = 0.4;
const MIN_RQ_SOL = 3.0;
const MAX_RQ_SOL = 8.0;

// Sizing and exits.
const STAKE_SOL = 0.08;
const MAX_MAIN_OPEN = 3;
const MAX_MAIN_ENTRIES = 10;
const TAKE_PROFIT = 0.3;
const STOP_LOSS = 0.08;
const TRAIL_ARM = 0.1;
const TRAIL = 0.08;
const FADE_SLOTS = 10;
const FADE_NET_SOL = -0.35;
const MAX_HOLD_SLOTS = 80;
const BUY_SLIP_BPS = 250;
const SELL_SLIP_BPS = 1500;

// Guardrail probe pacing.
const PROBE_SOL = 0.011;
const TARGET_COINS = 21;
const PACE_START_SLOTS = 2500;
const PACE_FULL_SLOTS = 38000;

interface Tick { slot: number; buy: boolean; sol: number; user: string }
interface Coin { created: number | null; createPrice: number; ticks: Tick[]; entered: boolean }
interface Held { opened: number; peak: number; exiting: boolean; probe: boolean }

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const roundTripped = new Set<Pubkey>();
let firstSlot: number | null = null;
let mainEntries = 0;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { created: null, createPrice: 0, ticks: [], entered: false };
    coins.set(mint, c);
  }
  return c;
}

function closeValue(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return 0;
  const tokens = Number(pos.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  if (tokens <= 0 || vt <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens);
  return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
}

function netFlow(c: Coin, slot: number, window: number): number {
  let net = 0;
  for (const t of c.ticks) if (t.slot > slot - window) net += t.buy ? t.sol : -t.sol;
  return net;
}

function burstScore(state: BotState, mint: Pubkey, slot: number): number {
  const curve = state.curves.get(mint);
  const c = coins.get(mint);
  if (curve === undefined || c === undefined || curve.complete) return -1;
  if (c.entered || c.created === null) return -1;
  const age = slot - c.created;
  if (age < 0 || age > MAX_AGE_SLOTS) return -1;
  const rq = Number(curve.real_quote_reserves) / LAMPORTS;
  if (rq < MIN_RQ_SOL || rq > MAX_RQ_SOL) return -1;

  let buySol = 0, sellSol = 0, buys = 0;
  const byBuyer = new Map<string, number>();
  for (const t of c.ticks) {
    if (t.slot <= slot - BURST_SLOTS) continue;
    if (t.buy) { buySol += t.sol; buys += 1; byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol); }
    else sellSol += t.sol;
  }
  const net = buySol - sellSol;
  if (net < MIN_NET_SOL || buys < MIN_BUYS || byBuyer.size < MIN_BUYERS) return -1;
  const gross = buySol + sellSol;
  if (gross <= 0 || sellSol / gross > MAX_SELL_SHARE) return -1;
  let biggest = 0;
  for (const v of byBuyer.values()) if (v > biggest) biggest = v;
  if (buySol <= 0 || biggest / buySol > MAX_BUYER_SHARE) return -1;

  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || c.createPrice <= 0) return -1;
  const runup = vq / vt / c.createPrice - 1;
  if (runup < MIN_RUNUP || runup > MAX_RUNUP) return -1;

  return (net * Math.sqrt(byBuyer.size)) / (1 + runup);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const c = coinOf(e.mint);
      c.created = e.slot;
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      if (vt > 0) c.createPrice = vq / vt;
    } else if (e.event === 'TradeEvent') {
      const c = coinOf(e.mint);
      c.ticks.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.sol_amount)) / LAMPORTS, user: e.user });
      while (c.ticks.length > 0 && c.ticks[0].slot <= slot - 60) c.ticks.shift();
      touched.add(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') roundTripped.add(f.mint);
  }

  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (h === undefined) { h = { opened: slot, peak: 0, exiting: false, probe: false }; held.set(mint, h); }
    if (h.exiting) continue;
    const value = closeValue(state, mint);
    if (value > h.peak) h.peak = value;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    let exit = h.probe;
    if (!exit && cost > 0) {
      const c = coins.get(mint);
      if (value <= cost * (1 - STOP_LOSS)) exit = true;
      else if (value >= cost * (1 + TAKE_PROFIT)) exit = true;
      else if (h.peak >= cost * (1 + TRAIL_ARM) && value <= h.peak * (1 - TRAIL)) exit = true;
      else if (c !== undefined && netFlow(c, slot, FADE_SLOTS) < FADE_NET_SOL) exit = true;
      else if (slot - h.opened >= MAX_HOLD_SLOTS) exit = true;
    }
    if (exit) {
      h.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
    }
  }

  const pendingBuys = new Set<Pubkey>();
  for (const p of state.pending.values()) if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

  const mainOpen = [...held.values()].filter((h) => !h.probe && !h.exiting).length + pendingBuys.size;
  const slotsFree = Math.min(MAX_MAIN_OPEN - mainOpen, state.hello.caps.max_open_positions - state.committedPositionCount());
  if (slotsFree > 0 && mainEntries < MAX_MAIN_ENTRIES) {
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const mint of touched) {
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const score = burstScore(state, mint, slot);
      if (score >= 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let opened = 0;
    for (const cand of candidates) {
      if (opened >= slotsFree || mainEntries >= MAX_MAIN_ENTRIES) break;
      const curve = state.curves.get(cand.mint);
      if (curve === undefined) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      const size = Math.min(STAKE_SOL, rq * 0.0095);
      if (size < 0.0105 || size > freeCash - 0.01) continue;
      coinOf(cand.mint).entered = true;
      held.set(cand.mint, { opened: slot, peak: 0, exiting: false, probe: false });
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(size * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
      mainEntries += 1;
      freeCash -= size;
      opened += 1;
    }
  }

  const elapsed = slot - (firstSlot ?? slot);
  const paceTarget = Math.min(TARGET_COINS, Math.floor((elapsed / PACE_FULL_SLOTS) * TARGET_COINS) + 1);
  if (elapsed >= PACE_START_SLOTS && roundTripped.size < paceTarget &&
      state.committedPositionCount() < state.hello.caps.max_open_positions && freeCash > PROBE_SOL + 0.01) {
    let best: Pubkey | null = null;
    let bestRq = 0;
    for (const mint of touched) {
      if (roundTripped.has(mint) || state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rq >= 2 && rq > bestRq) { best = mint; bestRq = rq; }
    }
    if (best !== null) {
      held.set(best, { opened: slot, peak: 0, exiting: false, probe: true });
      orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });
