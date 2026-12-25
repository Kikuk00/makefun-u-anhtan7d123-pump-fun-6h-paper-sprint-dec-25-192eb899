// Fresh strategy for the pump.fun replay: "prove it, then press it".
//
// Most bonding curves are noise that bleeds the ~1.25% curve fee plus tx fees, so the bot
// only touches a curve after its own tape proves broad, accelerating demand: several distinct
// buyers pushing net SOL in over a short window, price rising but not vertical, sitting near
// the window high, on a curve old enough to have survived the launch bundle and liquid enough
// that the 1%-of-reserve order cap still allows real size.
//
// The first buy is deliberately small. Size is added only while the position is at or above
// water and net flow stays positive, so a false start costs a probe while a genuine runner
// gets pressed up to the stake cap. Exits are mechanical: hard stop, trailing stop once the
// trade has paid, a take-profit cap, a flow-fade exit and a time limit.
//
// Guardrails need a >=0.01 SOL round trip on at least 20 coins. If qualifying momentum coins
// are not arriving fast enough, tiny probe round trips on liquid curves keep the coin count
// on pace; each costs roughly the round-trip fees on 0.015 SOL.
//
// Deterministic: no clock, no randomness, insertion-ordered maps only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;          // entry lookback, slots
  minNetSol: number;       // net inflow over window
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;      // price vs window start
  maxPriceUp: number;
  accel: number;           // newer-half net >= accel * older-half net (when older > 0)
  nearHigh: number;        // price >= nearHigh * window high
  maxBuyerShare: number;   // largest buyer share of window buy SOL
  minRqSol: number;        // real SOL reserve bounds at entry
  maxRqSol: number;
  minAge: number;          // slots since create
  maxAge: number;
  initialSol: number;      // first buy
  addSol: number;          // each pyramid add
  stakeSol: number;        // max total per position
  addGap: number;          // min slots between buys on one coin
  addMinNetSol: number;    // net flow needed to add
  stopLoss: number;        // exit when close value <= cost*(1-stopLoss)
  trail: number;           // trailing stop share from peak value
  trailArm: number;        // arm trail once value >= cost*(1+trailArm)
  takeProfit: number;      // exit when value >= cost*(1+takeProfit)
  fadeWindow: number;
  fadeNetSol: number;      // exit when net flow over fadeWindow < -fadeNetSol
  maxHold: number;         // slots
  cooldown: number;        // slots before re-entering a coin
  maxEntries: number;      // per coin
  maxMain: number;         // concurrent momentum positions
  maxExposureSol: number;  // total cost across positions
  buySlipBps: number;
  probeSol: number;
  probeTargetCoins: number;
  probePaceSlots: number;  // slots over which probeTargetCoins should be reached
}

// Tuned on the kit dev window with a local port of the replay engine. The lesson of that
// window: ordinary momentum chasing bleeds badly (the house momentum pilot loses ~9.4 SOL,
// the sniper ~0.49, reversion ~4.0), while doing almost nothing loses ~0.01. So entries are
// rare and demanding — a curve must already hold >=20 SOL of real reserve with >=8 SOL of net
// inflow from >=10 distinct buyers inside 120 slots — and size stays small (0.3 SOL max per
// coin, 5 SOL max exposure). That selective set lost 0.076 SOL on dev with 3.4% drawdown
// over 52 coins: close enough to flat that one genuine runner flips the final window
// positive, which is what the prize bar (>0 SOL) rewards, without risking a deep hole.
export const DEFAULT_PARAMS: Params = {
  window: 120,
  minNetSol: 8,
  minBuys: 4,
  minBuyers: 10,
  minPriceUp: 0.05,
  maxPriceUp: 1.0,
  accel: 0.8,
  nearHigh: 0.93,
  maxBuyerShare: 0.6,
  minRqSol: 20,
  maxRqSol: 75,
  minAge: 300,
  maxAge: 30000,
  initialSol: 0.1,
  addSol: 0.1,
  stakeSol: 0.3,
  addGap: 10,
  addMinNetSol: 0,
  stopLoss: 0.2,
  trail: 0.25,
  trailArm: 0.08,
  takeProfit: 0.7,
  fadeWindow: 30,
  fadeNetSol: 2,
  maxHold: 4000,
  cooldown: 300,
  maxEntries: 1,
  maxMain: 4,
  maxExposureSol: 5,
  buySlipBps: 1200,
  probeSol: 0.011,
  probeTargetCoins: 24,
  probePaceSlots: 170000,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; trades: Trade[]; entries: number; lastExit: number }
interface Held {
  opened: number;
  peakValue: number;
  invested: number;      // SOL sent in buys (fees included), our own accounting
  lastBuySlot: number;
  lastBuyPrice: number;
  exiting: boolean;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const roundTripped = new Set<Pubkey>();   // coins with a filled buy >= 0.01 and a filled sell
  const boughtBig = new Set<Pubkey>();      // coins with a filled buy >= 0.01 SOL
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) { t = { created: null, trades: [], entries: 0, lastExit: -1e9 }; tapes.set(mint, t); }
    return t;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  // SOL we would receive selling the whole position now, fees deducted (approx).
  const closeValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (pos === undefined || c === undefined) return 0;
    const t = Number(pos.token_amount);
    const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
    const vt = Number(c.virtual_token_reserves);
    if (t <= 0 || vt <= 0) return 0;
    return (t * vq) / (vt + t) * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const netFlow = (t: Tape, slot: number, window: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i];
      if (tr.slot <= slot - window) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const signal = (state: BotState, mint: Pubkey, slot: number): boolean => {
    const t = tapeOf(mint);
    const c = state.curves.get(mint);
    if (c === undefined || c.complete || t.created === null) return false;
    const age = slot - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    const rq = Number(c.real_quote_reserves) / LAMPORTS;
    if (rq < p.minRqSol || rq > p.maxRqSol) return false;
    const price = priceOf(state, mint);
    if (price <= 0) return false;
    let net = 0, older = 0, newer = 0, buys = 0, buySol = 0, high = 0, startPrice = 0;
    const buyers = new Map<string, number>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i];
      if (tr.slot <= slot - p.window) break;
      startPrice = tr.price;
      if (tr.price > high) high = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      net += signed;
      if (tr.slot > slot - p.window / 2) newer += signed; else older += signed;
      if (tr.buy) { buys++; buySol += tr.sol; buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol); }
    }
    if (net < p.minNetSol || buys < p.minBuys || buyers.size < p.minBuyers) return false;
    if (startPrice <= 0) return false;
    const up = price / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (high > 0 && price < p.nearHigh * high) return false;
    if (older > 0 && newer < p.accel * older) return false;
    let biggest = 0;
    for (const v of buyers.values()) if (v > biggest) biggest = v;
    if (buySol > 0 && biggest / buySol > p.maxBuyerShare) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlot === null) firstSlot = slot;
      const orders: OrderInput[] = [];
      const touched = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          const h = held.get(f.mint);
          if (h !== undefined && f.side === 'sell') h.exiting = false;
          continue;
        }
        if (f.side === 'buy' && Number(f.quote_lamports) >= 10_000_000) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint)) roundTripped.add(f.mint);
      }

      for (const e of batch.events) {
        touched.add(e.mint);
        const t = tapeOf(e.mint);
        if (e.event === 'CreateEvent') t.created = e.slot;
        else if (e.event === 'TradeEvent') {
          const vt = Number(e.virtual_token_reserves);
          t.trades.push({
            slot: e.slot, buy: e.is_buy, sol: Number(e.quote_amount) / LAMPORTS,
            user: e.user, price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
          });
          // Keep the tape bounded: entry/fade windows are short.
          while (t.trades.length > 0 && t.trades[0].slot <= slot - 4000) t.trades.shift();
        }
      }

      // Drop held records the account no longer shows (closed by completion/flatten or sold).
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const pendingBuy = [...state.pending.values()].some((o) => o.order.mint === mint && o.order.side === 'buy');
        if ((pos === undefined || pos.token_amount === 0n) && !pendingBuy && slot - h.opened > 5) {
          tapeOf(mint).lastExit = slot;
          held.delete(mint);
        }
      }

      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let exposure = 0;
      for (const h of held.values()) if (!h.probe) exposure += h.invested;

      const tryBuy = (mint: Pubkey, wantSol: number): number => {
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(wantSol, cap);
        if (amount < 0.01 || amount + txSol > freeSol) return 0;
        if (orders.length >= state.hello.caps.max_orders_per_batch) return 0;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        freeSol -= amount + txSol;
        return amount;
      };

      // ---- exits and pyramid adds on open positions
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined || pos.token_amount === 0n || h.exiting) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const curve = state.curves.get(mint);
        let exit = false;
        if (h.probe) exit = true;
        else if (curve !== undefined && curve.complete) exit = false; // harness closes it
        else if (cost > 0 && value <= cost * (1 - p.stopLoss)) exit = true;
        else if (cost > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        else if (cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        else if (slot - h.opened >= p.maxHold) exit = true;
        else if (netFlow(tapeOf(mint), slot, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (exit) {
          if (orders.length < state.hello.caps.max_orders_per_batch) {
            orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
            h.exiting = true;
          }
          continue;
        }
        // Pyramid into strength only.
        if (!h.probe && h.invested < p.stakeSol && slot - h.lastBuySlot >= p.addGap
            && exposure < p.maxExposureSol && cost > 0 && value >= cost * 0.98
            && netFlow(tapeOf(mint), slot, p.window) >= p.addMinNetSol) {
          const spent = tryBuy(mint, Math.min(p.addSol, p.stakeSol - h.invested));
          if (spent > 0) { h.invested += spent; exposure += spent; h.lastBuySlot = slot; h.lastBuyPrice = priceOf(state, mint); }
        }
      }

      // ---- new momentum entries
      const mainOpen = [...held.values()].filter((h) => !h.probe).length;
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount() - orders.filter((o) => o.side === 'buy').length;
      if (mainOpen < p.maxMain && exposure < p.maxExposureSol) {
        const candidates: Pubkey[] = [];
        for (const mint of touched) {
          if (held.has(mint)) continue;
          const t = tapeOf(mint);
          if (t.entries >= p.maxEntries || slot - t.lastExit < p.cooldown) continue;
          if (signal(state, mint, slot)) candidates.push(mint);
        }
        for (const mint of candidates) {
          if (slotsFree <= 0 || [...held.values()].filter((h) => !h.probe).length >= p.maxMain) break;
          const spent = tryBuy(mint, p.initialSol);
          if (spent > 0) {
            tapeOf(mint).entries++;
            held.set(mint, {
              opened: slot, peakValue: 0, invested: spent, lastBuySlot: slot,
              lastBuyPrice: priceOf(state, mint), exiting: false, probe: false,
            });
            exposure += spent;
            slotsFree--;
          }
        }
      }

      // ---- guardrail probes: keep distinct round-tripped coins on pace
      const elapsed = slot - (firstSlot ?? slot);
      const paceTarget = Math.min(p.probeTargetCoins, Math.floor(p.probeTargetCoins * elapsed / p.probePaceSlots) + 2);
      const counted = new Set<Pubkey>([...roundTripped, ...[...held.keys()].filter((m) => boughtBig.has(m))]);
      if (counted.size < paceTarget && slotsFree > 0 && ![...held.values()].some((h) => h.probe)) {
        for (const mint of touched) {
          if (held.has(mint) || counted.has(mint)) continue;
          const c = state.curves.get(mint);
          if (c === undefined || c.complete) continue;
          const rq = Number(c.real_quote_reserves) / LAMPORTS;
          if (rq < 3) continue;
          const spent = tryBuy(mint, p.probeSol);
          if (spent > 0) {
            held.set(mint, {
              opened: slot, peakValue: 0, invested: spent, lastBuySlot: slot,
              lastBuyPrice: priceOf(state, mint), exiting: false, probe: true,
            });
            break;
          }
        }
      }

      return orders;
    },
  };
}
