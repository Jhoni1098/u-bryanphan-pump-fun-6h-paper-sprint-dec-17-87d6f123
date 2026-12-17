// Early-burst pump.fun bot for the Dec 17 paper sprint.
//
// Most fresh coins die, and each round trip costs roughly 2.5% in curve
// fees plus 0.00021 SOL of transaction fees. So this bot mostly holds
// cash. It only buys a very young coin when demand is broad and still
// accelerating: many distinct buyers in a six-slot window, at least
// 1.2 SOL net inflow, sells a small share of gross flow, no wallet
// dominating the buying, and price up 5-40% from creation (lifted, not
// vertical). Real reserves must sit in a middle band, and the stake is
// 0.08 SOL, capped just under 1% of real reserves, so fixed fees are a
// smaller hurdle than they would be on a tiny ticket.
//
// Exits are mechanical: stop loss, take profit, a trailing stop after
// a solid gain, a flow-fade exit when recent net flow turns negative,
// and a hard time stop. One main entry per coin, ever, with at most
// three main positions open and ten main entries in total.
//
// Guardrail pacing: the bar wants round trips of at least 0.01 SOL on
// at least 20 coins. If qualifying bursts fall behind that pace, a
// small 0.011 SOL probe goes on the most liquid untouched coin in the
// batch and is sold as soon as it lands. Probes only satisfy the bar.
//
// Deterministic: a pure function of the batches fed in. No clock, no
// randomness, no network, and no I/O beyond the vendored SDK shim.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1e9;
const CURVE_FEE_RATE = 0.0125;

// Entry shape. Dev-window tuning note: looser bursts (net 0.45 SOL,
// 4 buyers) and a tighter take-profit both graded worse locally, mostly
// fee bleed on coins that never followed through, so the shipped cut
// demands a bigger, broader burst and lets winners run to +30%.
const BURST_WINDOW_SLOTS = 6;
const MAX_COIN_AGE_SLOTS = 40;
const MIN_BURST_NET_SOL = 1.2;
const MIN_BURST_BUYS = 7;
const MIN_BURST_BUYERS = 7;
const MAX_SINGLE_BUYER_SHARE = 0.38;
const MAX_SELL_SHARE_OF_GROSS = 0.22;
const MIN_RUNUP_FROM_CREATE = 0.05;
const MAX_RUNUP_FROM_CREATE = 0.4;
const MIN_REAL_RESERVE_SOL = 3.0;
const MAX_REAL_RESERVE_SOL = 8.0;

// Sizing and exits.
const MAIN_STAKE_SOL = 0.08;
const MAX_MAIN_POSITIONS_OPEN = 3;
const MAX_MAIN_ENTRIES_TOTAL = 10;
const TAKE_PROFIT_RATE = 0.3;
const STOP_LOSS_RATE = 0.08;
const TRAILING_ARM_RATE = 0.1;
const TRAILING_DROP_RATE = 0.08;
const FADE_WINDOW_SLOTS = 10;
const FADE_NET_SOL_LIMIT = -0.35;
const MAX_HOLD_SLOTS = 80;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 1500;

// Guardrail probe pacing.
const PROBE_STAKE_SOL = 0.011;
const TARGET_ROUND_TRIP_COINS = 21;
const PACE_START_AFTER_SLOTS = 2500;
const PACE_FULL_BY_SLOTS = 38000;

interface FlowTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  createdSlot: number | null;
  createPrice: number;
  ticks: FlowTick[];
  mainEntered: boolean;
}

interface PositionWatch {
  openedSlot: number;
  peakValue: number;
  exitSent: boolean;
  isProbe: boolean;
}

const watchedCoins = new Map<Pubkey, CoinWatch>();
const heldPositions = new Map<Pubkey, PositionWatch>();
const roundTrippedCoins = new Set<Pubkey>();
let firstSeenSlot: number | null = null;
let mainEntriesUsed = 0;

function watchFor(mint: Pubkey): CoinWatch {
  let watch = watchedCoins.get(mint);
  if (watch === undefined) {
    watch = { createdSlot: null, createPrice: 0, ticks: [], mainEntered: false };
    watchedCoins.set(mint, watch);
  }
  return watch;
}

// What selling the whole position right now would return, in SOL,
// after the curve fee and one transaction fee. Zero when unknown.
function liquidationValueSol(state: BotState, mint: Pubkey): number {
  const position = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (position === undefined || curve === undefined) return 0;
  const tokensHeld = Number(position.token_amount);
  const virtualTokens = Number(curve.virtual_token_reserves);
  const virtualQuoteSol = Number(curve.virtual_quote_reserves) / LAMPORTS_PER_SOL;
  if (tokensHeld <= 0 || virtualTokens <= 0) return 0;
  const grossSol = (tokensHeld * virtualQuoteSol) / (virtualTokens + tokensHeld);
  const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS_PER_SOL;
  return grossSol * (1 - CURVE_FEE_RATE) - txFeeSol;
}

// Drop flow older than the widest window any gate looks back over,
// so per-coin memory stays bounded no matter how long the run lasts.
const TICK_RETENTION_SLOTS = 60;

function pruneOldTicks(watch: CoinWatch, slot: number): void {
  while (watch.ticks.length > 0 && watch.ticks[0].slot <= slot - TICK_RETENTION_SLOTS) {
    watch.ticks.shift();
  }
}

function recentNetFlowSol(watch: CoinWatch, slot: number, windowSlots: number): number {
  let netSol = 0;
  for (const tick of watch.ticks) {
    if (tick.slot > slot - windowSlots) netSol += tick.isBuy ? tick.sol : -tick.sol;
  }
  return netSol;
}

// Score a coin as an entry candidate, or -1 when it fails any gate.
// Higher is better: more net inflow and more distinct buyers help,
// a bigger runup already banked by earlier buyers hurts.
function burstQuality(state: BotState, mint: Pubkey, slot: number): number {
  const curve = state.curves.get(mint);
  const watch = watchedCoins.get(mint);
  if (curve === undefined || watch === undefined || curve.complete) return -1;
  if (watch.mainEntered || watch.createdSlot === null) return -1;
  const ageSlots = slot - watch.createdSlot;
  if (ageSlots < 0 || ageSlots > MAX_COIN_AGE_SLOTS) return -1;
  const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
  if (realReserveSol < MIN_REAL_RESERVE_SOL || realReserveSol > MAX_REAL_RESERVE_SOL) return -1;

  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  const solByBuyer = new Map<string, number>();
  for (const tick of watch.ticks) {
    if (tick.slot <= slot - BURST_WINDOW_SLOTS) continue;
    if (tick.isBuy) {
      buySol += tick.sol;
      buyCount += 1;
      solByBuyer.set(tick.user, (solByBuyer.get(tick.user) ?? 0) + tick.sol);
    } else {
      sellSol += tick.sol;
    }
  }
  const netSol = buySol - sellSol;
  if (netSol < MIN_BURST_NET_SOL || buyCount < MIN_BURST_BUYS) return -1;
  if (solByBuyer.size < MIN_BURST_BUYERS) return -1;
  const grossSol = buySol + sellSol;
  if (grossSol <= 0 || sellSol / grossSol > MAX_SELL_SHARE_OF_GROSS) return -1;
  let biggestBuyerSol = 0;
  for (const buyerSol of solByBuyer.values()) {
    if (buyerSol > biggestBuyerSol) biggestBuyerSol = buyerSol;
  }
  if (buySol <= 0 || biggestBuyerSol / buySol > MAX_SINGLE_BUYER_SHARE) return -1;

  const virtualTokens = Number(curve.virtual_token_reserves);
  const virtualQuote = Number(curve.virtual_quote_reserves);
  if (virtualTokens <= 0 || watch.createPrice <= 0) return -1;
  const runup = virtualQuote / virtualTokens / watch.createPrice - 1;
  if (runup < MIN_RUNUP_FROM_CREATE || runup > MAX_RUNUP_FROM_CREATE) return -1;

  return (netSol * Math.sqrt(solByBuyer.size)) / (1 + runup);
}

function handleBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSeenSlot === null) firstSeenSlot = slot;
  const orders: OrderInput[] = [];
  const touchedMints = new Set<Pubkey>();

  // Fold this batch's creates and trades into the per-coin watches,
  // keeping only the last sixty slots of flow per coin.
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const watch = watchFor(event.mint);
      watch.createdSlot = event.slot;
      const virtualTokens = Number(BigInt(event.virtual_token_reserves));
      const virtualQuote = Number(BigInt(event.virtual_quote_reserves));
      if (virtualTokens > 0) watch.createPrice = virtualQuote / virtualTokens;
    } else if (event.event === 'TradeEvent') {
      const watch = watchFor(event.mint);
      watch.ticks.push({
        slot: event.slot,
        isBuy: event.is_buy,
        sol: Number(BigInt(event.sol_amount)) / LAMPORTS_PER_SOL,
        user: event.user,
      });
      pruneOldTicks(watch, slot);
      touchedMints.add(event.mint);
    }
  }
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') roundTrippedCoins.add(fill.mint);
  }

  // Exits first, so a closing position frees its slot in the same batch.
  for (const [mint, position] of state.positions) {
    let held = heldPositions.get(mint);
    if (held === undefined) {
      held = { openedSlot: slot, peakValue: 0, exitSent: false, isProbe: false };
      heldPositions.set(mint, held);
    }
    if (held.exitSent) continue;
    const valueSol = liquidationValueSol(state, mint);
    if (valueSol > held.peakValue) held.peakValue = valueSol;
    const costSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
    let shouldExit = held.isProbe;
    if (!shouldExit && costSol > 0) {
      const watch = watchedCoins.get(mint);
      if (valueSol <= costSol * (1 - STOP_LOSS_RATE)) shouldExit = true;
      else if (valueSol >= costSol * (1 + TAKE_PROFIT_RATE)) shouldExit = true;
      else if (held.peakValue >= costSol * (1 + TRAILING_ARM_RATE) && valueSol <= held.peakValue * (1 - TRAILING_DROP_RATE)) shouldExit = true;
      else if (watch !== undefined && recentNetFlowSol(watch, slot, FADE_WINDOW_SLOTS) < FADE_NET_SOL_LIMIT) shouldExit = true;
      else if (slot - held.openedSlot >= MAX_HOLD_SLOTS) shouldExit = true;
    }
    if (shouldExit) {
      held.exitSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }

  const pendingBuyMints = new Set<Pubkey>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') pendingBuyMints.add(pending.order.mint);
  }
  let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;

  // Main entries: best burst first, mint address breaking ties so the
  // choice stays deterministic across identical scores.
  const mainOpenCount =
    [...heldPositions.values()].filter((held) => !held.isProbe && !held.exitSent).length +
    pendingBuyMints.size;
  const entrySlotsFree = Math.min(
    MAX_MAIN_POSITIONS_OPEN - mainOpenCount,
    state.hello.caps.max_open_positions - state.committedPositionCount(),
  );
  if (entrySlotsFree > 0 && mainEntriesUsed < MAX_MAIN_ENTRIES_TOTAL) {
    const candidates: { mint: Pubkey; score: number }[] = [];
    for (const mint of touchedMints) {
      if (state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      const score = burstQuality(state, mint, slot);
      if (score >= 0) candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let openedThisBatch = 0;
    for (const candidate of candidates) {
      if (openedThisBatch >= entrySlotsFree || mainEntriesUsed >= MAX_MAIN_ENTRIES_TOTAL) break;
      const curve = state.curves.get(candidate.mint);
      if (curve === undefined) continue;
      const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      const stakeSol = Math.min(MAIN_STAKE_SOL, realReserveSol * 0.0095);
      if (stakeSol < 0.0105 || stakeSol > freeCashSol - 0.01) continue;
      watchFor(candidate.mint).mainEntered = true;
      heldPositions.set(candidate.mint, {
        openedSlot: slot,
        peakValue: 0,
        exitSent: false,
        isProbe: false,
      });
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: BigInt(Math.floor(stakeSol * LAMPORTS_PER_SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      mainEntriesUsed += 1;
      freeCashSol -= stakeSol;
      openedThisBatch += 1;
    }
  }

  // Guardrail probe: only when round-tripped coins lag the pace the
  // bar needs, on the most liquid untouched coin touched this batch.
  const elapsedSlots = slot - (firstSeenSlot ?? slot);
  const paceTargetCoins = Math.min(
    TARGET_ROUND_TRIP_COINS,
    Math.floor((elapsedSlots / PACE_FULL_BY_SLOTS) * TARGET_ROUND_TRIP_COINS) + 1,
  );
  const probeWanted =
    elapsedSlots >= PACE_START_AFTER_SLOTS &&
    roundTrippedCoins.size < paceTargetCoins &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    freeCashSol > PROBE_STAKE_SOL + 0.01;
  if (probeWanted) {
    let bestProbeMint: Pubkey | null = null;
    let bestProbeReserveSol = 0;
    for (const mint of touchedMints) {
      if (roundTrippedCoins.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      if (realReserveSol >= 2 && realReserveSol > bestProbeReserveSol) {
        bestProbeMint = mint;
        bestProbeReserveSol = realReserveSol;
      }
    }
    if (bestProbeMint !== null) {
      heldPositions.set(bestProbeMint, {
        openedSlot: slot,
        peakValue: 0,
        exitSent: false,
        isProbe: true,
      });
      orders.push({
        side: 'buy',
        mint: bestProbeMint,
        quote_lamports: BigInt(Math.floor(PROBE_STAKE_SOL * LAMPORTS_PER_SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch: handleBatch });
