// Pump.fun paper-trading bot: momentum-confirmation sniper with a fast cycle.
//
// Idea, built from first principles: a fresh pump.fun coin either finds real buyers
// in its first seconds or dies. This bot never buys a launch blind. It watches each
// coin's opening tape for a few slots and buys only when the tape shows genuine,
// dispersed buy pressure: several distinct non-creator buyers, net SOL inflow, no
// whale dump in progress, and the creator still holding. It then exits fast: take
// profit at +30% (half the position at +15%), stop out at -12%, trail winners once
// they are +20% up, dump on a creator sell or a flow reversal, and never hold
// longer than MAX_HOLD slots. Fast exits free the 5-position cap so the bot cycles
// through many coins — the guardrail needs 20+ coins with a >= 0.01 SOL round trip,
// and a 0.06 SOL stake clears that bar with room for fees.
//
// The harness speaks agent-fun/replay/v2: hello first, then one batch per slot with
// the slot's events, marks and fills, then done. Orders decided on a batch fill two
// slots later (latency), pay 95+30 bps curve fees plus 105,000 lamports per order,
// and buys on one mint in one reply share a 1% of real reserve size cap.
//
// Deterministic: a pure function of the hello and the batches (slot numbers and
// event data only). No clock, no environment, no Math.random.

import {
  BPS,
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const STAKE_LAMPORTS = 60_000_000n; // 0.06 SOL per coin
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL: below this the tx fee eats the trade
const ENTRY_MIN_AGE = 2; // slots since create before a first buy may be decided
const ENTRY_MAX_AGE = 10; // slots since create after which a coin is never entered
const FLOW_WINDOW = 6; // slots of recent tape used for the entry flow read
const MIN_BUYERS = 4; // distinct non-creator buyers seen before entry
const MIN_WINDOW_BUY_SOL = 250_000_000n; // 0.25 SOL bought in the flow window
const MIN_NET_FLOW_SOL = 80_000_000n; // 0.08 SOL net inflow in the flow window
const MAX_DEV_BUY_SOL = 1_500_000_000n; // 1.5 SOL: creator buying more smells bundled
const MAX_BIG_SELL_BPS = 2500n; // one non-creator sell over 25% of real reserve: dump
const MIN_REAL_SOL = 200_000_000n; // 0.2 SOL real reserve: too thin to trade
const MAX_REAL_SOL = 20_000_000_000n; // 20 SOL: already pumped past the entry
const MIN_RUNUP_BPS = 300n; // price already +3% from create: buy strength, not hope
const MAX_RUNUP_BPS = 6000n; // price over +60% from create: do not chase
const TP_BPS = 2500n; // +25%: sell everything
const TP1_BPS = 1200n; // +12%: sell half
const TP1_PART_BPS = 5000n; // half of the position at TP1
const SL_BPS = 800n; // -8%: sell everything
const TRAIL_ARM_BPS = 1500n; // +15%: arm the trailing stop
const TRAIL_BPS = 800n; // -8% from the best value seen: sell everything
const MAX_HOLD_SLOTS = 30; // never hold longer than this
const STALE_SLOTS = 60; // no trade for this long: sell
const EXIT_FLOW_SOL = -50_000_000n; // recent net flow below -0.05 SOL: sell
const SLIPPAGE_BPS = 10_000; // wide open: never refuse a fill over latency drift

/** Curve fees on a sell: protocol 95 bps + creator 30 bps. */
const FEE_BPS = 125n;

// ------------------------------------------------------------------ tape

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  trades: number;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  recent: Tick[];
  boughtOnce: boolean;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  best: bigint;
  tookTp1: boolean;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) pays after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();

function readEvents(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      coins.set(e.mint, {
        mint: e.mint,
        createSlot: e.slot,
        creator: e.creator,
        vq0: BigInt(e.virtual_quote_reserves),
        vt0: BigInt(e.virtual_token_reserves),
        devBuy: 0n,
        devSold: false,
        trades: 0,
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0n,
        lastTradeSlot: e.slot,
        recent: [],
        boughtOnce: false,
        done: false,
        complete: false,
      });
    } else if (e.event === 'TradeEvent') {
      const c = coins.get(e.mint);
      if (c === undefined) continue;
      const sol = BigInt(e.sol_amount);
      const isDev = e.user === c.creator;
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      c.recent.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      if (e.is_buy) {
        c.bought += sol;
        if (isDev && e.slot === c.createSlot) c.devBuy += sol;
        else if (!isDev) c.buyers.add(e.user);
      } else if (isDev) {
        c.devSold = true;
      } else {
        c.soldByOthers += sol;
        const reserveBefore = BigInt(e.real_quote_reserves) + sol;
        if (reserveBefore > 0n) {
          const bps = (sol * BPS) / reserveBefore;
          if (bps > c.bigSellBps) c.bigSellBps = bps;
        }
      }
    } else {
      const c = coins.get(e.mint);
      if (c !== undefined) {
        c.complete = true;
        c.done = true;
      }
    }
  }
}

/** Net SOL flow and distinct buyers over the last FLOW_WINDOW slots. */
function flow(c: Coin, slot: number): { net: bigint; bought: bigint; buyers: number } {
  const from = slot - FLOW_WINDOW;
  let drop = 0;
  while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
  if (drop > 0) c.recent.splice(0, drop);
  let net = 0n;
  let bought = 0n;
  const buyers = new Set<Pubkey>();
  for (const t of c.recent) {
    if (t.isBuy) {
      net += t.sol;
      bought += t.sol;
      if (t.user !== c.creator) buyers.add(t.user);
    } else {
      net -= t.sol;
    }
  }
  return { net, bought, buyers: buyers.size };
}

function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

await runBot({
  onBatch(state, batch) {
    readEvents(batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();

    // --- fold fills: track held positions, drop ones the harness closed ---
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') {
        const h = held.get(f.mint);
        if (f.side === 'buy' && h === undefined) {
          held.set(f.mint, {
            openedSlot: f.slot,
            txPaid: BigInt(f.tx_fee_lamports),
            best: 0n,
            tookTp1: false,
            devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
          });
        } else if (h !== undefined) {
          h.txPaid += BigInt(f.tx_fee_lamports);
        }
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
    }

    // --- exits first: free the position cap before any new entry ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (hasPending(state, mint, 'sell')) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = { openedSlot: state.slot, txPaid: tx, best: 0n, tookTp1: false, devSoldAtOpen: c?.devSold ?? false };
        held.set(mint, h);
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - tx;
      const basis = pos.cost_lamports + h.txPaid;
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0n) {
        // Partial take-profit at +15%: sell half, keep the runner.
        if (!h.tookTp1 && value * BPS >= basis * (BPS + TP1_BPS)) {
          const part = (pos.token_amount * TP1_PART_BPS) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: SLIPPAGE_BPS });
            h.tookTp1 = true;
            h.best = 0n;
            continue;
          }
        }
        if (value * BPS >= basis * (BPS + TP_BPS)) exit = true;
        if (value * BPS <= basis * (BPS - SL_BPS)) exit = true;
        if (h.best * BPS >= basis * (BPS + TRAIL_ARM_BPS) && value * BPS <= h.best * (BPS - TRAIL_BPS)) exit = true;
      }
      if (state.slot - h.openedSlot >= MAX_HOLD_SLOTS) exit = true;
      if (c !== undefined) {
        if (c.devSold && !h.devSoldAtOpen) exit = true; // creator sold while held: leave now
        if (state.slot - c.lastTradeSlot >= STALE_SLOTS) exit = true;
        if (flow(c, state.slot).net < EXIT_FLOW_SOL) exit = true;
      }
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
      if (c !== undefined) c.done = true;
    }

    // --- entries: one buy per coin, only inside the entry window ---
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let open = state.committedPositionCount();
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete || c.boughtOnce) continue;
      const age = state.slot - c.createSlot;
      if (age > ENTRY_MAX_AGE) {
        c.done = true;
        continue;
      }
      if (age < ENTRY_MIN_AGE) continue;
      if (open >= state.hello.caps.max_open_positions) continue;
      if (state.positions.has(c.mint) || hasPending(state, c.mint, 'buy')) continue;
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      // Rug / bundle filters: permanent failures close the coin for good.
      if (c.devSold || c.devBuy > MAX_DEV_BUY_SOL || c.bigSellBps > MAX_BIG_SELL_BPS) {
        c.done = true;
        continue;
      }
      const rq = curve.real_quote_reserves;
      if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
      if (c.buyers.size < MIN_BUYERS) continue;
      const fl = flow(c, state.slot);
      if (fl.bought < MIN_WINDOW_BUY_SOL || fl.net < MIN_NET_FLOW_SOL || fl.buyers < MIN_BUYERS) continue;
      const runup = (curve.virtual_quote_reserves * c.vt0 * BPS) / (curve.virtual_token_reserves * c.vq0);
      if (runup > BPS + MAX_RUNUP_BPS || runup < BPS + MIN_RUNUP_BPS) continue;
      const maxBuy = state.maxBuyLamports(c.mint);
      const amount = STAKE_LAMPORTS < maxBuy ? STAKE_LAMPORTS : maxBuy;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
      free -= amount + tx;
      open += 1;
      c.boughtOnce = true;
    }
    return orders;
  },
});
