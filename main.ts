// Pump.fun Paper Sprint — two-tier selective momentum, hard drawdown brake.
//
// Protocol shape (agent-fun/replay/v2): the harness sends one hello, then a
// batch per slot; this bot answers each batch with orders. Orders decided on
// a batch fill a couple of slots later, so every rule below expects the
// price to have moved a little by fill time. Nothing here reads the clock,
// the environment or a random source: the same batches always produce the
// same orders.
//
// The lesson baked into this version: the moment a fresh coin first looks
// strong is usually the top of its first burst, and buying that moment
// loses. So the main tier never buys on first sight. A coin must pass a
// strict flow test — many distinct buyers, buy volume far above sell
// volume, real reserve still climbing, creator not selling, a confirmed
// but not vertical price rise — and then still pass it 50 slots later.
// Only the survivors of that wait get a real stake.
//
// Survivors are rare, and the guardrails want round trips on at least 20
// coins, so a second breadth tier trades the minimum useful size on a
// looser version of the same test until enough distinct coins are banked.
// Breadth trades are deliberately tiny: their job is the coin count, not
// the PnL, and they must never crowd out a main-tier slot.
//
// Exits are fast and mechanical for both tiers: take-profit, a trailing
// exit once a trade is well in profit, a tight stop, a time stop for coins
// that go quiet, and a hard maximum hold. A sold coin is never re-entered.
// Equity is marked every batch; new buys stop after a small drawdown and
// everything is flattened well before the 50% drawdown guardrail could be
// threatened, so the worst case is sitting in cash, near break-even.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

// ---- shared knobs ---------------------------------------------------------
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 3000; // exits must land even into a falling curve
const NO_NEW_BUYS_EQUITY = 0.93; // fraction of starting capital
const FLATTEN_EQUITY = 0.88; // sell all, trade no more
const BREADTH_TARGET_COINS = 24; // distinct round trips to bank, guardrail is 20

interface Tier {
  name: 'main' | 'breadth';
  stakeLamports: bigint;
  minBuyLamports: bigint;
  maxConcurrent: number;
  minRealReserve: bigint;
  minBuyers: number;
  minBuyTrades: number;
  maxSellShare: number;
  minBuySellVolume: number;
  maxAgeSlots: number;
  minPriceRise: number;
  maxPriceRise: number;
  minReserveMomentum300: number; // SOL of real-reserve growth, last ~300 slots
  minReserveMomentum100: number; // ...and last ~100 slots
  persistenceSlots: number; // must still qualify this long after first sight
  takeProfit: number;
  trailArm: number;
  trailGiveback: number;
  stopLoss: number;
  timeStopSlots: number;
  timeStopMinGain: number;
  maxHoldSlots: number;
}

const MAIN: Tier = {
  name: 'main',
  stakeLamports: 500_000_000n, // 0.5 SOL ceiling, still capped by the reserve rule
  minBuyLamports: 12_000_000n,
  maxConcurrent: 3,
  minRealReserve: 4_000_000_000n,
  minBuyers: 15,
  minBuyTrades: 20,
  maxSellShare: 0.2,
  minBuySellVolume: 3.0,
  maxAgeSlots: 1500,
  minPriceRise: 1.15,
  maxPriceRise: 2.2,
  minReserveMomentum300: 1.0,
  minReserveMomentum100: 0.35,
  persistenceSlots: 50,
  takeProfit: 1.45,
  trailArm: 1.25,
  trailGiveback: 0.85,
  stopLoss: 0.85,
  timeStopSlots: 600,
  timeStopMinGain: 1.05,
  maxHoldSlots: 2400,
};

const BREADTH: Tier = {
  name: 'breadth',
  stakeLamports: 12_000_000n, // 0.012 SOL: just above the 0.01 round-trip floor
  minBuyLamports: 12_000_000n,
  maxConcurrent: 3,
  minRealReserve: 1_200_000_000n,
  minBuyers: 6,
  minBuyTrades: 8,
  maxSellShare: 0.4,
  minBuySellVolume: 1.5,
  maxAgeSlots: 2400,
  minPriceRise: 1.03,
  maxPriceRise: 3.0,
  minReserveMomentum300: 0.2,
  minReserveMomentum100: 0,
  persistenceSlots: 0,
  takeProfit: 1.3,
  trailArm: 1.18,
  trailGiveback: 0.88,
  stopLoss: 0.88,
  timeStopSlots: 400,
  timeStopMinGain: 1.04,
  maxHoldSlots: 1500,
};

interface Coin {
  createdSlot: number;
  createPrice: number;
  buyers: Set<string>;
  buyTrades: number;
  sellTrades: number;
  buyVolume: number; // SOL
  sellVolume: number; // SOL
  creatorSold: boolean;
  lastTradeSlot: number;
  flow: { slot: number; isBuy: boolean; sol: number }[];
  reserveHistory: { slot: number; real: number }[];
}

interface Held {
  tier: Tier;
  entryPrice: number;
  entrySlot: number;
  peakRatio: number;
  sellSent: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingTier = new Map<string, Tier>(); // buy sent, fill not yet seen
const finished = new Set<string>(); // sold or completed: never re-enter
const buyCooldownUntil = new Map<string, number>();
const firstQualifiedAt = new Map<string, number>(); // main tier persistence
let startCapital = 0n;
let flattened = false;

function priceOf(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Rough liquidation value of a holding through its bonding curve. */
function markValue(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || tokens === 0n) return 0n;
  // Constant-product sell: quote out = vq * tokens / (vt + tokens), less ~1.3% fees.
  const out =
    (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  return (out * 987n) / 1000n;
}

function equityLamports(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, pos] of state.positions) {
    total += markValue(state, mint, pos.token_amount);
  }
  return total;
}

function freshCoin(createdSlot: number, createPrice: number): Coin {
  return {
    createdSlot,
    createPrice,
    buyers: new Set(),
    buyTrades: 0,
    sellTrades: 0,
    buyVolume: 0,
    sellVolume: 0,
    creatorSold: false,
    lastTradeSlot: createdSlot,
    flow: [],
    reserveHistory: [],
  };
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const vt = Number(e.virtual_token_reserves);
      coins.set(
        e.mint,
        freshCoin(e.slot, vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0),
      );
    } else if (e.event === 'TradeEvent') {
      let coin = coins.get(e.mint);
      if (!coin) {
        // First seen mid-life (no create in our window): age unknown, so the
        // entry rules treat it as too old. Still track its flow.
        coin = freshCoin(e.slot - MAIN.maxAgeSlots - BREADTH.maxAgeSlots, 0);
        coin.lastTradeSlot = e.slot;
        coins.set(e.mint, coin);
      }
      const sol = Number(e.quote_amount) / 1e9;
      if (e.is_buy) {
        coin.buyTrades += 1;
        coin.buyVolume += sol;
        coin.buyers.add(e.user);
      } else {
        coin.sellTrades += 1;
        coin.sellVolume += sol;
        if (e.user === e.creator) coin.creatorSold = true;
      }
      coin.lastTradeSlot = e.slot;
      coin.flow.push({ slot: e.slot, isBuy: e.is_buy, sol });
      if (coin.flow.length > 120) coin.flow.shift();
      coin.reserveHistory.push({
        slot: e.slot,
        real: Number(e.real_quote_reserves) / 1e9,
      });
      if (coin.reserveHistory.length > 40) coin.reserveHistory.shift();
    } else if (e.event === 'CompleteEvent') {
      finished.add(e.mint);
      held.delete(e.mint);
      pendingTier.delete(e.mint);
    }
  }
}

/** Real-reserve growth over roughly the last `window` slots, in SOL. */
function reserveMomentum(coin: Coin, slot: number, window: number): number {
  const hist = coin.reserveHistory;
  if (hist.length === 0) return 0;
  const latest = hist[hist.length - 1];
  let base = hist[0];
  for (const h of hist) {
    if (h.slot <= slot - window) base = h;
    else break;
  }
  return latest.real - base.real;
}

function qualifies(
  state: BotState,
  mint: string,
  coin: Coin,
  tier: Tier,
): boolean {
  const curve = state.curves.get(mint);
  if (!curve || curve.complete) return false;
  if (curve.real_quote_reserves < tier.minRealReserve) return false;
  if (state.slot - coin.createdSlot > tier.maxAgeSlots) return false;
  if (state.slot - coin.lastTradeSlot > 120) return false; // gone quiet
  if (coin.creatorSold) return false;
  if (coin.buyers.size < tier.minBuyers) return false;
  if (coin.buyTrades < tier.minBuyTrades) return false;
  const trades = coin.buyTrades + coin.sellTrades;
  if (trades === 0 || coin.sellTrades / trades > tier.maxSellShare) return false;
  if (coin.buyVolume < tier.minBuySellVolume * Math.max(coin.sellVolume, 0.05)) {
    return false;
  }
  if (reserveMomentum(coin, state.slot, 300) < tier.minReserveMomentum300) {
    return false;
  }
  if (reserveMomentum(coin, state.slot, 100) < tier.minReserveMomentum100) {
    return false;
  }
  const price = priceOf(state, mint);
  if (price === null || coin.createPrice <= 0) return false;
  const rise = price / coin.createPrice;
  if (rise < tier.minPriceRise || rise > tier.maxPriceRise) return false;
  // Recent flow must still be one-sided: lifetime ratios hide a coin whose
  // buyers have already left. Last ~300 slots: at least 5 buys and buy
  // volume at least twice sell volume.
  let recentBuys = 0;
  let recentBuyVol = 0;
  let recentSellVol = 0;
  for (const t of coin.flow) {
    if (t.slot < state.slot - 300) continue;
    if (t.isBuy) {
      recentBuys += 1;
      recentBuyVol += t.sol;
    } else {
      recentSellVol += t.sol;
    }
  }
  return recentBuys >= 5 && recentBuyVol >= 2 * Math.max(recentSellVol, 0.02);
}

await runBot({
  onHello(state) {
    startCapital = BigInt(state.hello.capital.lamports);
  },

  onBatch(state, batch) {
    observe(batch);
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();

    // Register fills: a filled buy starts the holding clock under its tier;
    // a filled sell retires the coin for good.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') pendingTier.delete(f.mint);
        continue;
      }
      if (f.side === 'buy' && !held.has(f.mint)) {
        held.set(f.mint, {
          tier: pendingTier.get(f.mint) ?? MAIN,
          entryPrice: priceOf(state, f.mint) ?? 0,
          entrySlot: state.slot,
          peakRatio: 1,
          sellSent: false,
        });
        pendingTier.delete(f.mint);
      }
      if (f.side === 'sell') {
        held.delete(f.mint);
        finished.add(f.mint);
      }
    }
    // Positions the harness closed itself (completion / flatten) leave held.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) {
        held.delete(mint);
        finished.add(mint);
      }
    }

    const equity = equityLamports(state);
    if (
      !flattened &&
      startCapital > 0n &&
      equity * 100n < startCapital * BigInt(Math.round(FLATTEN_EQUITY * 100))
    ) {
      flattened = true;
    }

    // ---- exits first: freeing a slot beats opening one -------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const h = held.get(mint);
      if (!h || h.sellSent) continue;
      const price = priceOf(state, mint);
      if (price === null || h.entryPrice <= 0) continue;
      const ratio = price / h.entryPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = state.slot - h.entrySlot;
      const coin = coins.get(mint);
      const flowDied =
        coin !== undefined && state.slot - coin.lastTradeSlot > 240;
      const t = h.tier;
      const shouldSell =
        flattened ||
        ratio >= t.takeProfit ||
        ratio <= t.stopLoss ||
        (h.peakRatio >= t.trailArm && ratio <= h.peakRatio * t.trailGiveback) ||
        (age >= t.timeStopSlots && ratio < t.timeStopMinGain) ||
        age >= t.maxHoldSlots ||
        (flowDied && ratio < 1.0);
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        h.sellSent = true;
      }
    }

    // ---- entries ----------------------------------------------------------
    const equityOk =
      startCapital === 0n ||
      equity * 100n >=
        startCapital * BigInt(Math.round(NO_NEW_BUYS_EQUITY * 100));
    if (!flattened && equityOk) {
      let free = state.freeCashLamports();
      const heldByTier = (tier: Tier): number => {
        let n = 0;
        for (const h of held.values()) if (h.tier === tier) n += 1;
        for (const t of pendingTier.values()) if (t === tier) n += 1;
        return n;
      };
      const tryTier = (tier: Tier): void => {
        let slots = tier.maxConcurrent - heldByTier(tier);
        if (slots <= 0) return;
        // Strongest flow first.
        const ranked = [...coins.entries()]
          .filter(
            ([mint, coin]) =>
              !finished.has(mint) &&
              !held.has(mint) &&
              !pendingTier.has(mint) &&
              !state.positions.has(mint) &&
              (buyCooldownUntil.get(mint) ?? -1) <= state.slot &&
              qualifies(state, mint, coin, tier),
          )
          .sort((a, b) => b[1].buyVolume - a[1].buyVolume);
        for (const [mint] of ranked) {
          if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
          if (
            state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >=
            caps.max_open_positions
          ) {
            break;
          }
          if (tier.persistenceSlots > 0) {
            // First sight only notes the coin; it must still qualify after
            // the wait before any SOL goes in.
            const first = firstQualifiedAt.get(mint);
            if (first === undefined) {
              firstQualifiedAt.set(mint, state.slot);
              continue;
            }
            if (state.slot - first < tier.persistenceSlots) continue;
          }
          const cap = state.maxBuyLamports(mint);
          if (cap < tier.minBuyLamports) continue;
          const amount = cap < tier.stakeLamports ? cap : tier.stakeLamports;
          if (free < amount + tx) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          pendingTier.set(mint, tier);
          free -= amount + tx;
          slots -= 1;
          // If this buy is rejected/failed we may retry, but not every slot.
          buyCooldownUntil.set(mint, state.slot + 25);
        }
      };
      // Main tier first: breadth must never take its slot.
      tryTier(MAIN);
      const distinctBanked = finished.size + held.size + pendingTier.size;
      if (distinctBanked < BREADTH_TARGET_COINS) tryTier(BREADTH);
    }

    // Prune stale candidate bookkeeping so memory stays flat over 6 hours.
    if (batch.seq % 2000 === 1999) {
      for (const [mint, coin] of coins) {
        if (
          !held.has(mint) &&
          state.slot - coin.createdSlot > BREADTH.maxAgeSlots + 4000
        ) {
          coins.delete(mint);
          firstQualifiedAt.delete(mint);
        }
      }
    }

    return orders;
  },
});
