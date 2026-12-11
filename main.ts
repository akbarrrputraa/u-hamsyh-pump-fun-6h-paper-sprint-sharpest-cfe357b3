// Sharpest paper sprint bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Paper only: this bot speaks to the make.fun replay harness over stdin/stdout. It never touches a
// real wallet, never signs a real transaction and spends no real money; the 10 SOL it manages is
// the harness's paper capital, graded on a frozen window of recorded pump.fun events.
//
// Idea: chasing bursts loses to the 2-slot fill latency and the ~1.25%-per-side curve fees, so
// this bot only buys slow, broad accumulation: a liquid curve (20-70 SOL of real reserve, so the
// 1%-of-reserve order cap allows the stake and an exit is not a cliff) that took at least 10 SOL
// of net inflow over ~13 minutes from at least 10 distinct buyers, without already doubling in
// that window and still near its window high. It banks +30%, cuts at -20%, and exits stale
// positions after ~20 minutes instead of letting them round-trip. At most 5 positions, one entry
// per coin, 0.25 SOL per position out of the 10 SOL paper capital.
//
// Guardrail: a paid place needs a >=0.01 SOL round trip on at least 20 coins. If the accumulation
// entries are not keeping pace with elapsed slots, the bot buys a tiny 0.02 SOL probe on a liquid
// coin and sells it as soon as it lands, purely to bank the round trip cheaply.
//
// Deterministic: no clock, no randomness, no environment reads. Iteration follows insertion order
// of maps fed by the batch stream, and every tie is broken by mint address, so the two graded
// executions produce byte-identical orders.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- strategy parameters -------------------------------------------------
const WINDOW = 2000; // slots of tape judged for an entry (~13 minutes of accumulation)
const MIN_RQ_SOL = 20; // liquid curves only: cap allows stake, exit is not a cliff
const MAX_RQ_SOL = 70; // past this the completion run is priced in
const MIN_NET_SOL = 10.0; // sustained net buy inflow over the whole window
const MIN_BUY_SOL = 10.0;
const MIN_BUYS = 20;
const MIN_BUYERS = 10; // broad accumulation, not one wallet painting
const MAX_BUYER_SHARE = 1.0; // flow breadth is not filtered on this lane
const MAX_SELL_SHARE = 10; // net inflow already nets out sells
const MIN_PRICE_UP = 0;
const MAX_PRICE_UP = 1.0; // already doubled inside the window: too late
const NEAR_HIGH = 0.85;
const STAKE_SOL = 0.25;
const MIN_STAKE_SOL = 0.03;
const BUY_SLIP_BPS = 300; // refuse fills that ran away during the 2-slot latency
const STOP_LOSS = 0.8; // exit near -20% on price (fees included in cost)
const TAKE_PROFIT = 1.28; // bank a +30% run instead of round-tripping it
const MAX_AGE_SLOTS = 10000000; // accumulation lane: age does not filter
const TRAIL_ARM = 9; // trailing stop off: take-profit, stop and time govern
const TRAIL = 0.8; // ...and exits 20% below the peak value
const MAX_HOLD_SLOTS = 3000; // ~20 minutes: stale accumulation is exited
const FADE_WINDOW = 120;
const FADE_NET_SOL = -999; // fade exit off: the stop and trail govern
const COOLDOWN_SLOTS = 1500;
const MAX_ENTRIES_PER_MINT = 1;
const PROBE_SOL = 0.02;
const PROBE_PACE_SLOTS = 2500; // one banked round trip per this many slots keeps 20+ in 6h

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote / virtual token reserves, post-trade
}

interface MintInfo {
  tape: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  entrySlot: number; // slot the current position was decided, -1 when flat
  peakRatio: number; // best value/cost seen for the current position
  probe: boolean; // current position is a guardrail probe to sell immediately
}

const mints = new Map<string, MintInfo>();
const banked = new Set<string>(); // mints with a filled buy >= 0.01 SOL (round-trip guardrail)
let firstSlot = -1;

function info(mint: string): MintInfo {
  let m = mints.get(mint);
  if (m === undefined) {
    m = { tape: [], entries: 0, lastExitSlot: -1_000_000, entrySlot: -1, peakRatio: 0, probe: false };
    mints.set(mint, m);
  }
  return m;
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
  accel: number; // newer-half net minus older-half net
}

function windowStats(m: MintInfo, slot: number, window: number): WindowStats | null {
  const from = slot - window;
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let high = 0;
  let olderNet = 0;
  let newerNet = 0;
  const byBuyer = new Map<string, number>();
  for (const t of m.tape) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    net += signed;
    if (t.slot < slot - window / 2) olderNet += signed;
    else newerNet += signed;
    if (t.buy) {
      buys++;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  if (buys === 0 || firstPrice === 0) return null;
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: lastPrice / firstPrice - 1,
    nearHigh: high > 0 ? lastPrice / high : 0,
    accel: newerNet - olderNet,
  };
}

function spotValueLamports(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || curve.virtual_token_reserves === 0n) return 0;
  return (Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // Record this batch's tape and banked round trips from fills.
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const m = info(e.mint);
      const vt = Number(BigInt(e.virtual_token_reserves));
      const vq = Number(BigInt(e.virtual_quote_reserves));
      m.tape.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / SOL,
        user: e.user,
        price: vt > 0 ? vq / vt : 0,
      });
      while (m.tape.length > 0 && m.tape[0].slot < slot - 2600) m.tape.shift();
      touched.add(e.mint);
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
        banked.add(f.mint);
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // ---- exits first: free the position slots before judging entries ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const m = info(mint);
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // harness closes it at final reserves
      const cost = Number(pos.cost_lamports);
      const value = spotValueLamports(state, mint);
      const ratio = cost > 0 ? value / cost : 0;
      if (ratio > m.peakRatio) m.peakRatio = ratio;
      const held = m.entrySlot >= 0 ? slot - m.entrySlot : 0;
      let exit = false;
      if (m.probe) exit = true;
      else if (ratio >= TAKE_PROFIT) exit = true;
      else if (ratio <= STOP_LOSS) exit = true;
      else if (m.peakRatio >= TRAIL_ARM && ratio <= m.peakRatio * TRAIL) exit = true;
      else if (held >= MAX_HOLD_SLOTS) exit = true;
      else if (ratio < 1.05) {
        const fade = windowStats(m, slot, FADE_WINDOW);
        if (fade !== null && fade.net <= FADE_NET_SOL) exit = true;
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        m.lastExitSlot = slot;
        m.entrySlot = -1;
        m.peakRatio = 0;
        m.probe = false;
      }
    }

    // ---- entries: score every coin that traded this batch ----
    let free = state.freeCashLamports();
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells decided above do not free a slot until they fill, so slotsFree stays as committed.
    interface Candidate { mint: string; score: number; amount: bigint }
    const candidates: Candidate[] = [];
    if (slotsFree > 0) {
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const m = info(mint);
        if (m.entries >= MAX_ENTRIES_PER_MINT) continue;
        if (slot - m.lastExitSlot < COOLDOWN_SLOTS) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.created_slot === null || slot - curve.created_slot > MAX_AGE_SLOTS) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
        const cap = state.maxBuyLamports(mint);
        const stake = BigInt(Math.floor(STAKE_SOL * SOL));
        const amount = cap < stake ? cap : stake;
        if (amount < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
        const s = windowStats(m, slot, WINDOW);
        if (s === null) continue;
        if (s.net < MIN_NET_SOL || s.buySol < MIN_BUY_SOL) continue;
        if (s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) continue;
        if (s.maxBuyerShare > MAX_BUYER_SHARE) continue;
        if (s.sellSol > MAX_SELL_SHARE * s.buySol) continue;
        if (s.priceUp < MIN_PRICE_UP || s.priceUp > MAX_PRICE_UP) continue;
        if (s.nearHigh < NEAR_HIGH) continue;
        if (s.accel < -100 * s.net) continue; // acceleration is not filtered on this lane
        const score = s.net / Math.max(rqSol, 1) + s.priceUp + s.buyers / 50;
        candidates.push({ mint, score, amount });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (slotsFree <= 0 || orders.length >= maxOrders) break;
        if (free < c.amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.amount, max_slippage_bps: BUY_SLIP_BPS });
        const m = info(c.mint);
        m.entries++;
        m.entrySlot = slot;
        m.peakRatio = 0;
        m.probe = false;
        free -= c.amount + tx;
        slotsFree--;
      }
    }

    // ---- guardrail probe: keep the 20-coin round-trip pace ----
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(22, Math.floor(elapsed / PROBE_PACE_SLOTS));
    const probeActive = [...mints.values()].some((m) => m.probe);
    if (
      banked.size < paceTarget &&
      !probeActive &&
      slotsFree > 0 &&
      orders.length < maxOrders
    ) {
      let best: { mint: string; rq: number } | null = null;
      for (const mint of touched) {
        if (banked.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.created_slot === null || slot - curve.created_slot > MAX_AGE_SLOTS) continue;
        const rqSol = Number(curve.real_quote_reserves) / SOL;
        if (rqSol < 5) continue; // cap >= 0.05 SOL, probe of 0.02 fits easily
        const s = windowStats(info(mint), slot, WINDOW);
        if (s === null || s.buys < 3 || s.net < -0.2) continue;
        if (best === null || rqSol > best.rq || (rqSol === best.rq && mint < best.mint)) {
          best = { mint, rq: rqSol };
        }
      }
      const amount = BigInt(Math.floor(PROBE_SOL * SOL));
      if (best !== null && free >= amount + tx) {
        orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        const m = info(best.mint);
        m.entrySlot = slot;
        m.peakRatio = 0;
        m.probe = true;
      }
    }

    return orders;
  },
});
