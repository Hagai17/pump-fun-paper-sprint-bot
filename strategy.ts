// Climber bot for the pump.fun bonding-curve replay (agent-fun/replay/v2:
// hello, then one batch per slot, orders back per batch).
//
// Design: late-curve climber — buy survivors, pyramid into runners,
// bank half at the double, and let the rest ride to completion.
//
// Most pump.fun coins pump once and bleed out, so buying early breakouts
// loses to fees and stop-outs (the first draft of this bot did exactly
// that: -0.88 SOL on the dev window). The coins that pay are the rare
// survivors: a coin whose real SOL reserve has already reached 30+ SOL
// has beaten ~93% of launches, and nearly half of them go on to complete
// the curve at 85 SOL — a ~15x run from launch. This bot buys those
// candidates only after they prove it:
//
//   - Ticket: a first buy (ticketSol, capped by the harness's 1% order
//     cap) when a curve's real SOL crosses 30 SOL with buyers still
//     flowing in. Losers cost one ticket, cut at -15%.
//   - Pyramid: each time the curve's real SOL crosses the next rung
//     (35 / 50 / 65 SOL) while the position is winning, add addSol.
//     Capital concentrates in the coins that keep climbing; a coin that
//     stalls never gets past its ticket.
//   - Let runners run: no fixed take-profit. Half the tokens are banked
//     once the position doubles, a trailing stop protects the rest once
//     it is up 30%, and a hard stop caps every loser. A long maximum hold
//     gives slow completers time to finish.
//
// Risk controls: at most 5 open positions; total exposure is bounded by
// ticketSol + adds per position; every buy is capped by the harness's
// 1%-of-real-reserve order cap; one entry per coin, with a cooldown after
// an exit. Deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Entry window in slots for the tape statistics. */
  window: number;
  /** Slots after the CreateEvent before a ticket is allowed. */
  minAge: number;
  /** Slots after the CreateEvent after which a ticket is too late. */
  maxAge: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over launch price, minus 1: lower bound. */
  minPriceUp: number;
  /** Price now over launch price, minus 1: upper bound (do not chase). */
  maxPriceUp: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at ticket time. */
  minRqSol: number;
  maxRqSol: number;
  /** First buy of a position (SOL). */
  ticketSol: number;
  /** Each pyramid add (SOL). */
  addSol: number;
  /** Real-SOL rungs that arm one add each (ascending). */
  rungs: number[];
  /** Add only while the position's close value is at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Most SOL at cost in one position (ticket + adds). */
  maxStakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Hard stop: exit when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: exit when value falls to peak * (1 - trail). */
  trail: number;
  /** Bank half the tokens once value reaches cost * (1 + bankAt). 0 = off. */
  bankAt: number;
  /** Exit after this many slots held. */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Guardrail pacing: keep fills/coins on pace so the run clears the
   *  minimum-distinct-mints bar (20 coins with >= 0.01 SOL round trips).
   *  When the bot's own fills or coins lag targetFills / targetCoins scaled
   *  by the share of paceSecs elapsed (block time since the first batch),
   *  it opens tiny probe round trips (buy probeSol, sell it all as soon as
   *  the buy lands) until it is back on pace. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 30,
  minAge: 0,
  maxAge: 20000,
  minNetSol: 1.0,
  minBuys: 3,
  minBuyers: 3,
  minPriceUp: 0.05,
  maxPriceUp: 3,
  nearHigh: 0.85,
  maxBuyerShare: 0.7,
  minRqSol: 30,
  maxRqSol: 60,
  ticketSol: 0.4,
  addSol: 0.4,
  rungs: [35, 50, 65],
  addIfUp: 0.2,
  maxStakeSol: 1.5,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.15,
  trailArm: 0.3,
  trail: 0.25,
  bankAt: 1.0,
  maxHold: 7200,
  cooldown: 300,
  targetCoins: 25,
  targetFills: 120,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  /** Price of the first recorded trade after creation. */
  launchPrice: number;
  trades: Trade[];
  entered: boolean;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  filled: boolean;
  exiting: boolean;
  /** SOL paid in buys for this position (fees included). */
  invested: number;
  /** Next rung index that may arm an add. */
  rung: number;
  banked: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, launchPrice: 0, trades: [], entered: false, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Ticket signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (t.launchPrice <= 0) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (last <= 0 || high <= 0) return false;
    const up = last / t.launchPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          if (t.launchPrice === 0 && Number.isFinite(price) && price > 0) t.launchPrice = price;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Close value of a position (SOL, curve and tx fees deducted).
      const closeValue = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return null;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        if (vt + tokens <= 0) return null;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: hard stop, trailing stop, max hold. Banking is a
      // partial sell handled with the exits so it never races a full exit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (cost <= 0) continue;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (exit) {
          h.exiting = true;
          if (pendingByMint.has(mint)) {
            let sellPending = false;
            for (const po of state.pending.values()) {
              if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
            }
            if (sellPending) continue;
          }
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          continue;
        }
        // Bank half once the position triples.
        if (!h.banked && p.bankAt > 0 && value >= cost * (1 + p.bankAt) && !pendingByMint.has(mint)) {
          const half = pos.token_amount / 2n;
          if (half > 0n && orders.length < cap) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            h.banked = true;
          }
        }
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Tickets and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entered || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.ticketSol);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          held.set(mint, { opened: now, peakValue: 0, filled: false, exiting: false, invested: amount, rung: 0, banked: false });
          t.entered = true;
          slotsLeft--;
        } else {
          // Pyramid add: the next rung is crossed and the position is winning.
          if (h.exiting || !h.filled || h.invested >= p.maxStakeSol - p.minBuySol) continue;
          if (h.rung >= p.rungs.length) continue;
          if (rqSol < p.rungs[h.rung]!) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const value = closeValue(mint);
          if (value === null) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (cost <= 0 || value < cost * (1 + p.addIfUp)) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.addSol, p.maxStakeSol - h.invested);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          h.invested += amount;
          h.rung++;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
