// Pump.fun replay bot: tiny probes into violent early buy flow, then press
// winners with reserve-scaled adds while flow stays positive. Exits harvest
// mature curves, cut losers, trail peaks, and flatten on flow reversal.
// A small pacer keeps the round-trip guardrail comfortably covered.
// Deterministic: decisions use only batch slot, events, marks and fills.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const FLOW_WINDOW = 180; // slots of trade flow behind every signal
const PROBE_SOL = 0.03;
const PACER_SOL = 0.012;
const PACER_TARGET_RT = 26; // guardrail asks 20 coins; keep margin
const ADD_FRACTION_OF_REAL = 0.0099; // under the 1% per-batch buy cap
const ADD_MIN_GAP_SLOTS = 2;
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 1000;
const EXIT_RETRY_SLOTS = 10;

interface Flow {
  queue: Array<[number, number, number]>; // slot, signed SOL, gross SOL
  head: number;
  net: number;
  gross: number;
  buy: number;
}

interface Held {
  kind: 'core' | 'pacer';
  firstSlot: number;
  lastAddSlot: number;
  peakRatio: number;
  trailArmed: boolean;
  exitNotBefore: number;
  exitSent: boolean;
}

const flows = new Map<string, Flow>();
const createdAt = new Map<string, number>();
const attempted = new Set<string>();
const held = new Map<string, Held>();
const boughtBig = new Set<string>(); // filled buy >= 0.01 SOL
const roundTripped = new Set<string>();
let firstBatchSlot = -1;

function flowOf(mint: string): Flow {
  let f = flows.get(mint);
  if (!f) {
    f = { queue: [], head: 0, net: 0, gross: 0, buy: 0 };
    flows.set(mint, f);
  }
  return f;
}

function pruneFlow(f: Flow, slot: number): void {
  const cutoff = slot - FLOW_WINDOW;
  while (f.head < f.queue.length && f.queue[f.head][0] <= cutoff) {
    const [, signed, gross] = f.queue[f.head];
    f.net -= signed;
    f.gross -= gross;
    if (signed > 0) f.buy -= gross;
    f.head += 1;
  }
  if (f.head > 512 && f.head * 2 > f.queue.length) {
    f.queue = f.queue.slice(f.head);
    f.head = 0;
  }
}

function buyShare(f: Flow): number {
  return f.gross > 0 ? f.buy / f.gross : 0;
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
}

function valueSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  const p = state.positions.get(mint);
  if (!c || !p || c.virtual_token_reserves <= 0n) return 0;
  return (Number(p.token_amount) / Number(c.virtual_token_reserves)) *
    (Number(c.virtual_quote_reserves) / LAMPORTS);
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / LAMPORTS;
  for (const mint of state.positions.keys()) total += valueSol(state, mint);
  return total;
}

function pendingSide(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function projectedRoundTrips(state: BotState): number {
  const seen = new Set(roundTripped);
  for (const mint of state.positions.keys()) {
    if (boughtBig.has(mint)) seen.add(mint);
  }
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && Number(p.order.quote_lamports) >= 0.01 * LAMPORTS) {
      seen.add(p.order.mint);
    }
  }
  return seen.size;
}

function ingest(state: BotState, batch: Batch): string[] {
  const touched: string[] = [];
  const seenTouched = new Set<string>();
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy' &&
        Number(fill.quote_lamports) >= 0.01 * LAMPORTS) {
      boughtBig.add(fill.mint);
    }
    if (fill.status === 'filled' && fill.side === 'sell' && boughtBig.has(fill.mint)) {
      roundTripped.add(fill.mint);
    }
    const h = held.get(fill.mint);
    if (h && fill.side === 'sell') {
      h.exitSent = false;
      if (fill.status !== 'filled') h.exitNotBefore = batch.slot + EXIT_RETRY_SLOTS;
    }
    if (h && fill.side === 'buy' && fill.status !== 'filled' &&
        !state.positions.has(fill.mint)) {
      held.delete(fill.mint);
    }
  }
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      createdAt.set(ev.mint, ev.slot);
    } else if (ev.event === 'TradeEvent') {
      const sol = Number(ev.sol_amount) / LAMPORTS;
      if (Number.isFinite(sol) && sol > 0) {
        const f = flowOf(ev.mint);
        const signed = ev.is_buy ? sol : -sol;
        f.queue.push([ev.slot, signed, sol]);
        f.net += signed;
        f.gross += sol;
        if (ev.is_buy) f.buy += sol;
        pruneFlow(f, batch.slot);
      }
      if (!seenTouched.has(ev.mint)) {
        seenTouched.add(ev.mint);
        touched.push(ev.mint);
      }
    }
  }
  // Forget metadata for positions that are gone with nothing in flight.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingSide(state, mint, 'buy')) {
      held.delete(mint);
    }
  }
  return touched;
}

function exitReason(state: BotState, mint: string, h: Held, slot: number): boolean {
  const pos = state.positions.get(mint);
  if (!pos) return false;
  const cost = Number(pos.cost_lamports) / LAMPORTS;
  const value = valueSol(state, mint);
  if (!(cost > 0) || !Number.isFinite(value)) return false;
  const ratio = value / cost;
  if (ratio > h.peakRatio) h.peakRatio = ratio;
  if (h.peakRatio >= 1.2) h.trailArmed = true;
  const real = realSol(state, mint);
  const f = flowOf(mint);
  pruneFlow(f, slot);
  if (h.kind === 'pacer') {
    return real >= 75 || ratio >= 1.15 || ratio <= 0.92 || slot - h.firstSlot >= 60;
  }
  if (real >= 72) return true; // harvest a mature curve
  if (ratio < 0.8) return true; // hard stop
  if (h.trailArmed && ratio < h.peakRatio * 0.45) return true; // 55% trail
  if (slot - h.firstSlot >= 2500) return true; // time stop
  if (f.net < -3 && ratio < 1) return true; // flow reversal while red
  return false;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstBatchSlot < 0) firstBatchSlot = batch.slot;
  const touched = ingest(state, batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const maxPositions = state.hello.caps.max_open_positions;
  let cashLeft = Number(state.freeCashLamports()) / LAMPORTS;
  let committed = state.committedPositionCount();
  const equity = equitySol(state);

  // 1) Exits first: free slots and lock in or cut every position by rule.
  const heldMints = [...state.positions.keys()].sort();
  for (const mint of heldMints) {
    if (orders.length >= maxOrders) break;
    let h = held.get(mint);
    if (!h) {
      h = { kind: 'core', firstSlot: slot, lastAddSlot: slot, peakRatio: 0,
            trailArmed: false, exitNotBefore: 0, exitSent: false };
      held.set(mint, h);
    }
    if (h.exitSent || slot < h.exitNotBefore) continue;
    if (pendingSide(state, mint, 'sell')) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (!exitReason(state, mint, h, slot)) continue;
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount <= 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount,
                  max_slippage_bps: SELL_SLIPPAGE_BPS });
    h.exitSent = true;
  }

  // 2) Adds: press core winners whose flow is still net positive.
  for (const mint of heldMints) {
    if (orders.length >= maxOrders) break;
    const h = held.get(mint);
    const pos = state.positions.get(mint);
    if (!h || !pos || h.kind !== 'core' || h.exitSent) continue;
    if (slot - h.lastAddSlot < ADD_MIN_GAP_SLOTS) continue;
    if (pendingSide(state, mint, 'buy') || pendingSide(state, mint, 'sell')) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const real = realSol(state, mint);
    if (real < 10) continue;
    const f = flowOf(mint);
    pruneFlow(f, slot);
    if (f.net < 4) continue;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    const value = valueSol(state, mint);
    if (!(cost > 0) || !Number.isFinite(value)) continue;
    const ratio = value / cost;
    if (ratio < 1.0 || ratio > 8) continue;
    const cap = Math.max(5, 0.4 * equity);
    const headroom = cap - cost;
    if (headroom <= 0) continue;
    let size = Math.min(ADD_FRACTION_OF_REAL * real, headroom, cashLeft - 0.05);
    const batchCap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    size = Math.min(size, batchCap * 0.99);
    if (!(size >= 0.01)) continue;
    orders.push({ side: 'buy', mint,
                  quote_lamports: BigInt(Math.floor(size * LAMPORTS)),
                  max_slippage_bps: BUY_SLIPPAGE_BPS });
    h.lastAddSlot = slot;
    cashLeft -= size;
  }

  // 3) Probes: one tiny attempt per mint into extreme early buy flow.
  interface Candidate { mint: string; net: number; wave: number }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    if (attempted.has(mint) || state.positions.has(mint)) continue;
    const born = createdAt.get(mint);
    if (born === undefined) continue;
    const age = slot - born;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const real = realSol(state, mint);
    const f = flowOf(mint);
    pruneFlow(f, slot);
    const share = buyShare(f);
    const newborn = age <= 3 && real >= 5 && real <= 15 && f.net >= 12 && share >= 0.85;
    const secondWave = age <= 60 && real >= 30 && real <= 65 && f.net >= 25 && share >= 0.85;
    if (newborn) candidates.push({ mint, net: f.net, wave: 0 });
    else if (secondWave) candidates.push({ mint, net: f.net, wave: 1 });
  }
  candidates.sort((a, b) => a.wave - b.wave || b.net - a.net ||
    (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
  for (const cand of candidates) {
    if (orders.length >= maxOrders || committed >= maxPositions) break;
    if (cashLeft < PROBE_SOL + 0.02) break;
    const batchCap = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
    if (batchCap < PROBE_SOL) continue;
    orders.push({ side: 'buy', mint: cand.mint,
                  quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
                  max_slippage_bps: BUY_SLIPPAGE_BPS });
    attempted.add(cand.mint);
    held.set(cand.mint, { kind: 'core', firstSlot: slot, lastAddSlot: slot,
                           peakRatio: 0, trailArmed: false, exitNotBefore: 0,
                           exitSent: false });
    committed += 1;
    cashLeft -= PROBE_SOL;
  }

  // 4) Pacer: only while round trips lag the guardrail target, and only
  //    with a spare slot so it never blocks a core probe for long.
  if (orders.length < maxOrders && committed < maxPositions - 1 &&
      projectedRoundTrips(state) < PACER_TARGET_RT && cashLeft >= PACER_SOL + 0.02) {
    let best: { mint: string; net: number } | null = null;
    for (const mint of touched) {
      if (attempted.has(mint) || state.positions.has(mint)) continue;
      const born = createdAt.get(mint);
      if (born === undefined || slot - born > 60) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      if (realSol(state, mint) < 5) continue;
      const f = flowOf(mint);
      pruneFlow(f, slot);
      if (f.net < 5 || buyShare(f) < 0.7) continue;
      if (!best || f.net > best.net ||
          (f.net === best.net && mint < best.mint)) {
        best = { mint, net: f.net };
      }
    }
    if (best) {
      const batchCap = Number(state.maxBuyLamports(best.mint)) / LAMPORTS;
      if (batchCap >= PACER_SOL) {
        orders.push({ side: 'buy', mint: best.mint,
                      quote_lamports: BigInt(Math.floor(PACER_SOL * LAMPORTS)),
                      max_slippage_bps: BUY_SLIPPAGE_BPS });
        attempted.add(best.mint);
        held.set(best.mint, { kind: 'pacer', firstSlot: slot, lastAddSlot: slot,
                              peakRatio: 0, trailArmed: false, exitNotBefore: 0,
                              exitSent: false });
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
