/**
 * Paradigm pm-AMM reserve curve, dynamic time-decay liquidity accrual,
 * exact 6-direction swap quoting (2% USDC-leg fee), optimal EV arbitrage sizing,
 * and LVR comparison vs CPMM and LMSR.
 */

import { capitalPhi, i80f48ToNumber, phi, phiInv } from "./normalMath.ts";

export const SWAP_FEE_BPS = 200; // 2% fee on USDC leg; YES<->NO is free
export const Z_CLAMP = 5.9; // Program sell-side z clamp

export type SwapDirection =
  | "usdcToYes"
  | "usdcToNo"
  | "yesToUsdc"
  | "noToUsdc"
  | "yesToNo"
  | "noToYes";

export interface RawPmAmmMarket {
  address: string;
  marketId: number;
  name: string;
  startTs: number;
  endTs: number;
  lastAccrualTs: number;
  lZeroRaw: bigint | number;
  reserveYesRaw: bigint | number;
  reserveNoRaw: bigint | number;
  totalLpSharesRaw: bigint | number;
  resolved: boolean;
  winningSide: 0 | 1 | 2;
  initialPriceBps: number;
  creatorAuthority?: string;
}

export interface AccruedMarketState {
  address: string;
  marketId: number;
  name: string;
  startTs: number;
  endTs: number;
  /** Rescaled YES reserve in raw 6-decimal units. */
  x: number;
  /** Rescaled NO reserve in raw 6-decimal units. */
  y: number;
  lZero: number;
  lEff: number;
  priceYes: number;
  poolValueUsdc: number;
  dailyLvrUsdc: number;
  dailyLvrPct: number;
  secondsLeft: number;
  expired: boolean;
  resolved: boolean;
  winner: "yes" | "no" | null;
}

export interface SwapQuote {
  direction: SwapDirection;
  amountInRaw: number;
  outRaw: number;
  feeRaw: number;
  avgPrice: number;
  priceBefore: number;
  priceAfter: number;
  priceImpactAbs: number;
  minOutputRaw: number;
}

export interface OptimalArbPlan {
  action: "BUY_YES" | "BUY_NO" | "NO_EDGE";
  direction: SwapDirection | null;
  fairProbYes: number;
  ammProbYes: number;
  rawEdgeBps: number;
  optimalUsdcIn: number;
  expectedTokensOut: number;
  avgFillPrice: number;
  postTradePriceYes: number;
  netExpectedProfitUsdc: number;
  roiPct: number;
  perpHedgeUnits: number;
}

export interface AmmBenchmarkRow {
  price: number;
  pmAmmValueUsdc: number;
  pmAmmDailyLvrPct: number;
  cpmmValueUsdc: number;
  cpmmDailyLvrPct: number;
  lmsrDailyLvrPct: number;
}

const baseCurve = (u: number): number => u * capitalPhi(u) + phi(u);

function solveU(fn: (u: number) => number, target: number, increasing: boolean): number {
  let lo = -40;
  let hi = 40;
  for (let i = 0; i < 160; i++) {
    const mid = 0.5 * (lo + hi);
    const val = fn(mid);
    if (increasing ? val < target : val > target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

const xFromY = (y: number, L: number): number => y - L * solveU(baseCurve, y / L, true);

const yFromX = (x: number, L: number): number => {
  const u = solveU((v) => baseCurve(v) - v, x / L, false);
  return x + u * L;
};

/** Build synthetic accrued pm-AMM market reserves in raw 6-decimal units from L0, initialPrice, and remaining time. */
export function buildSyntheticMarket(params: {
  address: string;
  marketId: number;
  name: string;
  depositUsdc: number;
  initialProbYes: number;
  nowSecs: number;
  durationSecs: number;
}): AccruedMarketState {
  const p = Math.min(0.99, Math.max(0.01, params.initialProbYes));
  const u = phiInv(p);
  const cY = u * p + phi(u);
  const cX = cY - u;
  const cMax = Math.max(cX, cY);
  const rawDeposit = params.depositUsdc * 1e6;
  const lEff = rawDeposit / cMax;
  const remaining = Math.max(params.durationSecs, 1);
  const lZero = lEff / Math.sqrt(remaining);
  const x = lEff * cX;
  const y = lEff * cY;
  const pv = (lEff * phi(u)) / 1e6;
  const dailyLvr = pv / ((2 * remaining) / 86_400);

  return {
    address: params.address,
    marketId: params.marketId,
    name: params.name,
    startTs: params.nowSecs,
    endTs: params.nowSecs + remaining,
    x,
    y,
    lZero,
    lEff,
    priceYes: p,
    poolValueUsdc: pv,
    dailyLvrUsdc: dailyLvr,
    dailyLvrPct: pv > 0 ? (dailyLvr / pv) * 100 : 0,
    secondsLeft: remaining,
    expired: false,
    resolved: false,
    winner: null,
  };
}

/** Rescale on-chain stored reserves from lastAccrualTs to `nowSecs` matching the Solana program. */
export function accrueMarketState(m: RawPmAmmMarket, nowSecs: number): AccruedMarketState {
  const lZero = i80f48ToNumber(m.lZeroRaw);
  const secondsLeft = Math.max(m.endTs - nowSecs, 0);
  const lEff = lZero * Math.sqrt(Math.max(m.endTs - nowSecs, 1));
  const lLast = lZero * Math.sqrt(Math.max(m.endTs - m.lastAccrualTs, 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYesRaw) * scale;
  const y = i80f48ToNumber(m.reserveNoRaw) * scale;
  const winner = m.winningSide === 1 ? "yes" : m.winningSide === 2 ? "no" : null;
  const priceYes = winner ? (winner === "yes" ? 1 : 0) : lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
  const pv = lEff > 0 ? (lEff * phi(phiInv(Math.min(0.9999, Math.max(0.0001, priceYes))))) / 1e6 : 0;
  const dailyLvr = secondsLeft > 0 ? pv / ((2 * secondsLeft) / 86_400) : 0;

  return {
    address: m.address,
    marketId: m.marketId,
    name: m.name,
    startTs: m.startTs,
    endTs: m.endTs,
    x,
    y,
    lZero,
    lEff,
    priceYes,
    poolValueUsdc: pv,
    dailyLvrUsdc: dailyLvr,
    dailyLvrPct: pv > 0 ? (dailyLvr / pv) * 100 : 0,
    secondsLeft,
    expired: secondsLeft === 0,
    resolved: m.resolved,
    winner,
  };
}

function curveOutAndReserves(
  state: AccruedMarketState,
  direction: SwapDirection,
  dIn: number,
): { grossOut: number; nextX: number; nextY: number } {
  const { x, y, lEff: L } = state;
  const clampZ = (z: number) => Math.max(-Z_CLAMP, Math.min(Z_CLAMP, z));
  switch (direction) {
    case "usdcToYes": {
      const nextY = y + dIn;
      const nextX = xFromY(nextY, L);
      return { grossOut: dIn + (x - nextX), nextX, nextY };
    }
    case "usdcToNo": {
      const nextX = x + dIn;
      const nextY = yFromX(nextX, L);
      return { grossOut: dIn + (y - nextY), nextX, nextY };
    }
    case "yesToUsdc": {
      const z = clampZ((y - x - dIn) / L);
      const nextX = x + dIn;
      const nextY = L * baseCurve(z);
      return { grossOut: y - nextY, nextX, nextY };
    }
    case "noToUsdc": {
      const z = clampZ((y - x + dIn) / L);
      const nextY = y + dIn;
      const nextX = L * (baseCurve(z) - z);
      return { grossOut: x - nextX, nextX, nextY };
    }
    case "yesToNo": {
      const nextX = x + dIn;
      const nextY = yFromX(nextX, L);
      return { grossOut: y - nextY, nextX, nextY };
    }
    case "noToYes": {
      const nextY = y + dIn;
      const nextX = xFromY(nextY, L);
      return { grossOut: x - nextX, nextX, nextY };
    }
  }
}

/** Quote exact pm-AMM swap across all 6 directions, matching the on-chain 2% fee on USDC legs. */
export function quoteSwapExact(
  state: AccruedMarketState,
  direction: SwapDirection,
  amountInRaw: number,
  slippageBps: number = 100,
): SwapQuote {
  if (state.resolved || state.expired) {
    throw new Error("Market is resolved or expired");
  }
  if (amountInRaw <= 0 || state.lEff <= 0) {
    return {
      direction,
      amountInRaw,
      outRaw: 0,
      feeRaw: 0,
      avgPrice: 0,
      priceBefore: state.priceYes,
      priceAfter: state.priceYes,
      priceImpactAbs: 0,
      minOutputRaw: 0,
    };
  }
  const usdcIn = direction === "usdcToYes" || direction === "usdcToNo";
  const usdcOut = direction === "yesToUsdc" || direction === "noToUsdc";
  const feeIn = usdcIn ? Math.floor((amountInRaw * SWAP_FEE_BPS) / 10_000) : 0;
  const tradeIn = amountInRaw - feeIn;
  const { grossOut, nextX, nextY } = curveOutAndReserves(state, direction, tradeIn);
  const flooredGross = Math.max(Math.floor(grossOut), 0);
  const feeOut = usdcOut ? Math.floor((flooredGross * SWAP_FEE_BPS) / 10_000) : 0;
  const outRaw = Math.max(0, flooredGross - feeOut);
  const priceAfter = capitalPhi((nextY - nextX) / state.lEff);
  const minOutputRaw = Math.floor((outRaw * (10_000 - slippageBps)) / 10_000);
  return {
    direction,
    amountInRaw,
    outRaw,
    feeRaw: feeIn + feeOut,
    avgPrice: outRaw > 0 ? amountInRaw / outRaw : 0,
    priceBefore: state.priceYes,
    priceAfter,
    priceImpactAbs: Math.abs(priceAfter - state.priceYes),
    minOutputRaw,
  };
}

/**
 * Solve the USDC swap budget q* that maximizes fee-adjusted expected value
 * EV(q) = P_true_side * tokensOut(q) - q against a fair Perp probability,
 * accounting for 2% protocol fee and dynamic L_eff curve impact.
 */
export function solveOptimalArb(
  state: AccruedMarketState,
  fairProbYes: number,
  digitalDeltaPerDollar: number = 0,
): OptimalArbPlan {
  const ammProbYes = state.priceYes;
  const rawEdgeBps = Math.round((fairProbYes - ammProbYes) * 10_000);
  if (state.resolved || state.expired || state.lEff <= 0) {
    return {
      action: "NO_EDGE",
      direction: null,
      fairProbYes,
      ammProbYes,
      rawEdgeBps,
      optimalUsdcIn: 0,
      expectedTokensOut: 0,
      avgFillPrice: ammProbYes,
      postTradePriceYes: ammProbYes,
      netExpectedProfitUsdc: 0,
      roiPct: 0,
      perpHedgeUnits: 0,
    };
  }

  const buyYes = fairProbYes >= ammProbYes;
  const direction: SwapDirection = buyYes ? "usdcToYes" : "usdcToNo";
  const targetSideProb = buyYes ? fairProbYes : 1 - fairProbYes;
  const evUsdc = (qUsdc: number): number => {
    if (qUsdc <= 0) return 0;
    const quote = quoteSwapExact(state, direction, Math.round(qUsdc * 1e6));
    return targetSideProb * (quote.outRaw / 1e6) - qUsdc;
  };

  // Pool-proportional marginal probe checks whether edge clears the 2% USDC fee.
  const minProbe = Math.max(0.01, Math.min(0.25, state.poolValueUsdc * 0.02));
  const minTestEv = evUsdc(minProbe);
  if (minTestEv <= 0) {
    return {
      action: "NO_EDGE",
      direction: null,
      fairProbYes,
      ammProbYes,
      rawEdgeBps,
      optimalUsdcIn: 0,
      expectedTokensOut: 0,
      avgFillPrice: buyYes ? ammProbYes : 1 - ammProbYes,
      postTradePriceYes: ammProbYes,
      netExpectedProfitUsdc: 0,
      roiPct: 0,
      perpHedgeUnits: 0,
    };
  }

  // Bracket and golden-section optimize concave EV(q).
  const maxQ = Math.max(2, Math.min(25_000, state.poolValueUsdc * 12));
  let lo = minProbe;
  let hi = maxQ;
  const invPhi = (Math.sqrt(5) - 1) / 2;
  let c = hi - invPhi * (hi - lo);
  let d = lo + invPhi * (hi - lo);
  let fc = evUsdc(c);
  let fd = evUsdc(d);
  for (let i = 0; i < 42; i++) {
    if (fc < fd) {
      lo = c;
      c = d;
      fc = fd;
      d = lo + invPhi * (hi - lo);
      fd = evUsdc(d);
    } else {
      hi = d;
      d = c;
      fd = fc;
      c = hi - invPhi * (hi - lo);
      fc = evUsdc(c);
    }
  }
  const bestQ = Math.round(0.5 * (lo + hi) * 100) / 100;
  const finalQuote = quoteSwapExact(state, direction, Math.round(bestQ * 1e6));
  const tokensOut = finalQuote.outRaw / 1e6;
  const netEv = targetSideProb * tokensOut - bestQ;
  if (netEv <= 0.0005) {
    return {
      action: "NO_EDGE",
      direction: null,
      fairProbYes,
      ammProbYes,
      rawEdgeBps,
      optimalUsdcIn: 0,
      expectedTokensOut: 0,
      avgFillPrice: buyYes ? ammProbYes : 1 - ammProbYes,
      postTradePriceYes: ammProbYes,
      netExpectedProfitUsdc: 0,
      roiPct: 0,
      perpHedgeUnits: 0,
    };
  }

  // Short perp delta when long YES outcome, long perp delta when long NO outcome.
  const hedgeSign = buyYes ? -1 : 1;
  return {
    action: buyYes ? "BUY_YES" : "BUY_NO",
    direction,
    fairProbYes,
    ammProbYes,
    rawEdgeBps,
    optimalUsdcIn: bestQ,
    expectedTokensOut: tokensOut,
    avgFillPrice: tokensOut > 0 ? bestQ / tokensOut : 0,
    postTradePriceYes: finalQuote.priceAfter,
    netExpectedProfitUsdc: netEv,
    roiPct: bestQ > 0 ? (netEv / bestQ) * 100 : 0,
    perpHedgeUnits: hedgeSign * tokensOut * digitalDeltaPerDollar,
  };
}

/**
 * Compare Paradigm pm-AMM uniform LVR bleed against Uniswap-style CPMM and Hanson LMSR
 * across price levels for the same pool capital at P=0.5.
 */
export function compareAmmLvrCurves(poolValueAtHalfUsdc: number, remainingHours: number): AmmBenchmarkRow[] {
  const remainingDays = Math.max(remainingHours / 24, 1 / 24);
  const lEff = (poolValueAtHalfUsdc * 1e6) / phi(0);
  const prices = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
  const lmsrB = poolValueAtHalfUsdc / Math.LN2;
  const cpmmK = poolValueAtHalfUsdc * poolValueAtHalfUsdc; // calibrated so V_cpmm(0.5) = poolValueAtHalfUsdc
  const pmDailyFracPct = (1 / (2 * remainingDays)) * 100;

  return prices.map((p) => {
    const u = phiInv(p);
    const pmVal = (lEff * phi(u)) / 1e6;
    // CPMM pool value V(p) = 2 * sqrt(k * p * (1 - p)); relative gamma scales inversely near tails.
    const cpmmVal = 2 * Math.sqrt(cpmmK * p * (1 - p));
    const tailFactor = 0.25 / Math.max(p * (1 - p), 0.04);
    const cpmmDailyLvrPct = pmDailyFracPct * tailFactor;
    // LMSR value remaining under uniform liquidity parameter b at p vs pm-AMM uniform ratio.
    const lmsrVal = Math.max(0.05, lmsrB * (p * Math.log(p) + (1 - p) * Math.log(1 - p) + Math.LN2));
    const lmsrDailyLvrPct = (pmDailyFracPct * (poolValueAtHalfUsdc / lmsrVal) * (p * (1 - p))) / 0.25;

    return {
      price: p,
      pmAmmValueUsdc: pmVal,
      pmAmmDailyLvrPct: pmDailyFracPct,
      cpmmValueUsdc: cpmmVal,
      cpmmDailyLvrPct,
      lmsrDailyLvrPct,
    };
  });
}
