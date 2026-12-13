// Pump.fun 6h paper-replay bot: creator-clean early entries, pyramided.
//
// What the kit's dev window taught (24h, 1,222 coins; final is an unseen 6h):
//   * Coins whose creator self-bought a meaningful clip almost never
//     graduate (~1%): that buy is the bundle/rug setup. Coins pushed up by
//     strangers while the creator bought ~nothing graduate 10-19% of the
//     time, and their mean forward return is strongly positive even though
//     the median trade loses. The edge is a lottery with a fat right tail.
//   * Entry must be early and gradual: real reserve just crossing ~1.2 SOL
//     and still under 4 SOL, coin under 300 slots old. Coins that jump over
//     the band in one whale buy are dumps; waiting for "confirmation"
//     (many buyers, high reserve) buys the top and loses.
//   * The 1%-of-reserve order cap binds per batch, not per position, so a
//     position is built by pyramiding: small first clip, then add the cap
//     again every 15 slots while the position is at/above water and the
//     coin is still young, up to 0.8 SOL total cost.
//   * Exits protect the tail without strangling it: tight hard stop
//     (value/cost <= 0.92), creator-dump exit, quiet/time stops, sell half
//     at 2x, trailing stop (arm 1.4x, exit at 60% of peak) for the rest.
// Parameters were swept on the dev window and chosen on a plateau that is
// positive on every 6h block of it, not on the single best block.
//
// Guardrail care: at least 20 round trips of >= 0.01 SOL. The strategy
// naturally makes ~30-60 per 6h; if the pace ever projects under quota
// (a very quiet window), entry filters widen step by step. Exit rules
// never relax.
//
// Deterministic: no clock, no environment, no Math.random. Decisions depend
// only on hello/batch contents; candidate ties break on the mint string.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

const P = {
  // entry: early, gradual, creator-clean, at least two distinct buyers
  minRealSol: 1.2,
  maxRealSol: 4.5,
  maxAgeSlots: 300,
  creatorMaxBuySol: 0.05, // creator bought more than this: skip the coin
  minBuyers: 2,
  minPriceMult: 1.0,
  maxPriceMult: 10.0,
  // sizing / pyramiding
  posCapSol: 0.8, // max total cost per coin, built over batches
  minSizeSol: 0.012, // above the 0.01 SOL round-trip floor
  addIntervalSlots: 15,
  addMinRatio: 1.0, // add only while value/cost is at least this
  addMaxRealSol: 30.0,
  maxPositions: 5,
  cashReserveSol: 1.0,
  buySlippageBps: 3000,
  sellSlippageBps: 2500,
  // exits, as value/cost ratios (value = estimated net sell proceeds)
  takeProfitHalf: 2.0, // sell half
  trailArm: 1.4,
  trailDrop: 0.6, // exit when value falls to this share of its peak
  hardStop: 0.92,
  quietSlots: 500, // no trades for this long: momentum is dead, leave
  maxHoldSlots: 900,
  // quota pacing insurance
  quotaTarget: 22,
  quotaWindowSlots: 100_000, // ~6h at the dev window's slot rate
};

interface Coin {
  creator: string | null;
  createdSlot: number | null;
  creatorBuyVol: bigint;
  creatorSold: boolean;
  buyers: Set<string>;
  buyVol: bigint;
  sellVol: bigint;
  lastTradeSlot: number;
  entered: boolean; // one fresh entry per coin, ever
  lastAddSlot: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  soldHalf: boolean;
  sellPending: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let firstSlot = -1;
let roundTrips = 0;
const countedBuys = new Set<string>();

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      creator: null,
      createdSlot: null,
      creatorBuyVol: 0n,
      creatorSold: false,
      buyers: new Set(),
      buyVol: 0n,
      sellVol: 0n,
      lastTradeSlot: -1,
      entered: false,
      lastAddSlot: -1_000_000,
    };
    coins.set(mint, c);
  }
  return c;
}

// Estimated net lamports from selling `tokens` into the curve right now:
// constant-product gross, minus the 1.25% curve fees, minus the tx fee.
function sellValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0n;
  const gross = (curve.virtual_quote_reserves * tokens) / (curve.virtual_token_reserves + tokens);
  const net = (gross * 9875n) / 10_000n;
  const tx = state.txFeeLamports();
  return net > tx ? net - tx : 0n;
}

// Price relative to a fresh curve's price (30 SOL virtual / 1.073B tokens).
function priceMult(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  return price / (30_000_000_000 / 1_073_000_000_000_000);
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      c.lastTradeSlot = e.slot;
      const amount = BigInt(e.quote_amount);
      if (e.is_buy) {
        c.buyVol += amount;
        if (c.buyers.size < 300) c.buyers.add(e.user);
        if (c.creator !== null && e.user === c.creator) c.creatorBuyVol += amount;
      } else {
        c.sellVol += amount;
        if (c.creator !== null && e.user === c.creator) c.creatorSold = true;
      }
      if (c.creator === null) c.creator = e.creator;
    }
  }
  for (const f of batch.fills) {
    // Any sell resolution (filled, rejected or failed) frees the position to
    // try exiting again next batch; a failed tx must not wedge it forever.
    if (f.side === 'sell') {
      const h = held.get(f.mint);
      if (h) h.sellPending = false;
    }
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.quote_lamports) >= SOL / 100n) countedBuys.add(f.mint);
  }
}

// Quota insurance: widen entry filters only if the round-trip pace projects
// under the 20-coin guardrail. Never triggers at normal dev-window density.
function widened(state: BotState): boolean {
  const elapsed = state.slot - firstSlot;
  if (elapsed < 25_000) return false;
  const projected = ((roundTrips + countedBuys.size) * P.quotaWindowSlots) / elapsed;
  return projected < P.quotaTarget;
}

function entryOrders(state: BotState, batch: Batch, orderBudget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const wide = widened(state);
  const maxReal = (wide ? 7.0 : P.maxRealSol) * 1e9;
  const maxAge = wide ? 1200 : P.maxAgeSlots;
  const creatorMaxBuy = BigInt(Math.floor((wide ? 0.2 : P.creatorMaxBuySol) * 1e9));

  // Only coins bought in this batch can newly qualify (or be added to).
  const touched = new Set<string>();
  for (const e of batch.events) if (e.event === 'TradeEvent' && e.is_buy) touched.add(e.mint);

  interface Candidate { mint: string; score: number; size: bigint; isAdd: boolean }
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const c = coin(mint);
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || c.creatorSold) continue;
    if (c.creatorBuyVol > creatorMaxBuy) continue;
    const pos = state.positions.get(mint);
    const isAdd = pos !== undefined;
    if (!isAdd && c.entered) continue;
    if (isAdd && state.slot - c.lastAddSlot < P.addIntervalSlots) continue;
    if (c.createdSlot === null || state.slot - c.createdSlot > maxAge) continue;
    const real = Number(curve.real_quote_reserves);
    const realCap = isAdd ? P.addMaxRealSol * 1e9 : maxReal;
    if (real < P.minRealSol * 1e9 || real > realCap) continue;
    if (!isAdd && c.buyers.size < (wide ? 1 : P.minBuyers)) continue;
    if (c.buyVol === 0n || Number(c.sellVol) / Number(c.buyVol) > 1.0) continue;
    const mult = priceMult(state, mint);
    if (mult < P.minPriceMult || mult > P.maxPriceMult) continue;
    if (isAdd && pos.cost_lamports > 0n) {
      const ratio = Number(sellValue(state, mint, pos.token_amount)) / Number(pos.cost_lamports);
      if (ratio < P.addMinRatio) continue;
    }
    // Size: a hair under the harness cap (1% of real reserve), and never
    // past the per-coin cost cap when pyramiding.
    let size = (state.maxBuyLamports(mint) * 98n) / 100n;
    let cap = BigInt(Math.floor(P.posCapSol * 1e9));
    if (isAdd) cap -= pos.cost_lamports;
    if (size > cap) size = cap;
    if (size < BigInt(Math.floor(P.minSizeSol * 1e9))) continue;
    const inflow = 1 - Number(c.sellVol) / Number(c.buyVol);
    let score = c.buyers.size * inflow * (2 / (1 + mult));
    if (isAdd) score += 1000; // finish building proven coins first
    candidates.push({ mint, score, size, isAdd });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  let freeCash = state.freeCashLamports() - BigInt(Math.floor(P.cashReserveSol * 1e9));
  let slots = P.maxPositions - state.committedPositionCount();
  for (const cand of candidates) {
    if (orders.length >= orderBudget) break;
    if (!cand.isAdd && slots <= 0) break;
    if (cand.size > freeCash) continue;
    const c = coin(cand.mint);
    c.entered = true;
    c.lastAddSlot = state.slot;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: cand.size,
      max_slippage_bps: P.buySlippageBps,
    });
    freeCash -= cand.size + state.txFeeLamports();
    if (!cand.isAdd) slots -= 1;
  }
  return orders;
}

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let h = held.get(mint);
    if (!h) {
      h = { entrySlot: state.slot, peakRatio: 1, soldHalf: false, sellPending: false };
      held.set(mint, h);
    }
    if (h.sellPending) continue;
    const c = coin(mint);
    const value = sellValue(state, mint, pos.token_amount);
    const ratio = pos.cost_lamports > 0n ? Number(value) / Number(pos.cost_lamports) : 0;
    if (ratio > h.peakRatio) h.peakRatio = ratio;

    const sellAll = (why: string): void => {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: P.sellSlippageBps,
      });
      h.sellPending = true;
      if (countedBuys.has(mint)) {
        countedBuys.delete(mint);
        roundTrips += 1;
      }
      console.error(`exit ${why} ${mint} ratio=${ratio.toFixed(3)} slot=${state.slot}`);
    };

    if (c.creatorSold) sellAll('creator-dump');
    else if (ratio <= P.hardStop) sellAll('hard-stop');
    else if (h.peakRatio >= P.trailArm && ratio <= h.peakRatio * P.trailDrop) sellAll('trailing');
    else if (c.lastTradeSlot > 0 && state.slot - c.lastTradeSlot > P.quietSlots) sellAll('quiet');
    else if (state.slot - h.entrySlot > P.maxHoldSlots) sellAll('time-stop');
    else if (!h.soldHalf && ratio >= P.takeProfitHalf) {
      const half = pos.token_amount / 2n;
      if (half > 0n) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: half,
          max_slippage_bps: P.sellSlippageBps,
        });
        h.soldHalf = true;
        h.sellPending = true;
        console.error(`exit take-profit-half ${mint} ratio=${ratio.toFixed(3)} slot=${state.slot}`);
      }
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const exits = exitOrders(state);
    const entries = entryOrders(state, batch, Math.max(0, 8 - exits.length));
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
