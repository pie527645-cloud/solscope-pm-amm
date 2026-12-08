/**
 * Paradigm pm-AMM reserve curve, dynamic time-decay liquidity accrual,
 * exact 6-direction swap quoting (2% USDC-leg fee), optimal EV arbitrage sizing,
 * and LVR comparison vs CPMM and LMSR.
 */

import { capitalPhi, i80f48ToNumber, phi, phiInv, studentT8DigitalCall } from "./normalMath.ts";

export const SWAP_FEE_BPS = 200; // 2% fee on USDC leg; YES<->NO is free (sell quotes guard |z| >= 10)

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

export interface LpStressScenario {
  spotShockPct: number;
  shockedSpot: number;
  fairProbYes: number;
  pmAmmValueUsdc: number;
  cpmmValueUsdc: number;
  hedgedPmAmmValueUsdc: number;
  pmAmmPnlPct: number;
  cpmmPnlPct: number;
  hedgedPnlPct: number;
  pmVsCpmmUsdc: number;
}

export interface LpStressBacktestReport {
  initialPoolUsdc: number;
  initialProbYes: number;
  remainingHours: number;
  lpDeltaHedgeUnits: number;
  scenarios: LpStressScenario[];
}

const baseCurve = (u: number): number => u * capitalPhi(u) + phi(u);

function solveU(fn: (u: number) => number, target: number, increasing: boolean): number {
  const mag = Math.max(40, Math.abs(target) + 16);
  let lo = -mag;
  let hi = mag;
  for (let i = 0; i < 96; i++) {
    const mid = 0.5 * (lo + hi);
    const val = fn(mid);
    if (increasing ? val < target : val > target) lo = mid;
    else hi = mid;
    if (hi - lo < 1e-12) break;
  }
  return 0.5 * (lo + hi);
}

const xFromY = (y: number, L: number): number => {
  const ratio = y / L;
  if (ratio > 10) return Math.max(0, y - L * ratio);
  return Math.max(0, y - L * solveU(baseCurve, ratio, true));
};

const yFromX = (x: number, L: number): number => {
  const ratio = x / L;
  if (ratio > 10) return Math.max(0, x - L * ratio);
  const u = solveU((v) => baseCurve(v) - v, ratio, false);
  return Math.max(0, x + u * L);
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
      const z = (y - x - dIn) / L;
      const nextY = z <= -10 ? 0 : z >= 10 ? L * z : L * baseCurve(z);
      const grossOut = Math.max(0, y - nextY);
      const nextX = Math.max(0, x + dIn - grossOut);
      return { grossOut, nextX, nextY };
    }
    case "noToUsdc": {
      const z = (y - x + dIn) / L;
      const nextX = z >= 10 ? 0 : z <= -10 ? -L * z : L * (baseCurve(z) - z);
      const grossOut = Math.max(0, x - nextX);
      const nextY = Math.max(0, y + dIn - grossOut);
      return { grossOut, nextX, nextY };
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
    avgPrice: usdcOut ? (amountInRaw > 0 ? outRaw / amountInRaw : 0) : (outRaw > 0 ? amountInRaw / outRaw : 0),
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

  // Invariant-scaled marginal probe avoids tail collapse when P is near 0 or 1.
  const scaleUsdc = state.lEff / 1e6;
  const minProbe = Math.max(0.01, Math.min(0.25, Math.max(state.poolValueUsdc, scaleUsdc * 0.4) * 0.02));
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

  // Bracket and golden-section optimize concave EV(q) with tail-safe upper bound expansion.
  let maxQ = Math.max(2, Math.min(250_000, Math.max(state.poolValueUsdc * 12, scaleUsdc * 12)));
  while (maxQ < 500_000 && evUsdc(maxQ) > evUsdc(maxQ * 0.85)) {
    maxQ *= 2;
  }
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
    // LMSR market-maker max remaining value is b * H_2(p); relative LVR scales inversely with p*(1-p)*H_2(p).
    const h2 = Math.max(0.01, -(p * Math.log(p) + (1 - p) * Math.log(1 - p)));
    const lmsrDailyLvrPct = pmDailyFracPct * ((0.25 * Math.LN2) / (p * (1 - p) * h2));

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

/**
 * Stress-test pm-AMM LP inventory vs equivalent CPMM pool and a Perp delta-hedged pm-AMM LP
 * across spot shocks [-25%, +25%] after a fraction of the market horizon has elapsed.
 */
export function runLpHedgeStressBacktest(params: {
  poolUsdc: number;
  markPrice: number;
  strike: number;
  comparator?: "above" | "below";
  horizonHours: number;
  volatility: number;
  fundingAprPct?: number;
  elapsedFrac?: number;
}): LpStressBacktestReport {
  const poolUsdc = Math.max(10, params.poolUsdc);
  const comp = params.comparator ?? "above";
  const elapsedFrac = Math.min(0.9, Math.max(0.05, params.elapsedFrac ?? 0.5));
  const totalYears = Math.max(params.horizonHours, 1) / 8760;
  const remainingHours = Math.max(1, params.horizonHours * (1 - elapsedFrac));
  const remYears = remainingHours / 8760;
  const drift = (params.fundingAprPct ?? 0) / 100;
  const clampProb = (p: number) => Math.min(0.97, Math.max(0.03, p));

  const m0 = studentT8DigitalCall(params.markPrice, params.strike, totalYears, params.volatility, 0);
  const initialProbYes = clampProb(comp === "above" ? m0.probability : 1 - m0.probability);
  const lEff0 = (poolUsdc * 1e6) / phi(phiInv(initialProbYes));
  const decayRatio = Math.sqrt(1 - elapsedFrac);
  const cpmmK = (poolUsdc / (2 * Math.sqrt(initialProbYes * (1 - initialProbYes)))) ** 2;
  const daysElapsed = (params.horizonHours * elapsedFrac) / 24;
  const uniformDailyLvr = 1 / (2 * (Math.max(params.horizonHours, 1) / 24));

  // Capped first-order Perp delta hedge (0.35x pool notional cap prevents binary negative-gamma blowup).
  const dVdP = -(lEff0 / 1e6) * phiInv(initialProbYes);
  const sign = comp === "above" ? 1 : -1;
  const rawHedgeUnits = -(dVdP * sign * m0.digitalDeltaPerDollar);
  const maxHedgeUnits = (poolUsdc * 0.35) / Math.max(params.markPrice, 1e-6);
  const lpDeltaHedgeUnits = Math.sign(rawHedgeUnits) * Math.min(Math.abs(rawHedgeUnits), maxHedgeUnits);

  const shocks = [-25, -15, -5, 0, 5, 15, 25];
  const scenarios: LpStressScenario[] = shocks.map((spotShockPct) => {
    const shockedSpot = params.markPrice * (1 + spotShockPct / 100);
    const mT = studentT8DigitalCall(shockedSpot, params.strike, remYears, params.volatility, 0);
    const fairProbYes = clampProb(comp === "above" ? mT.probability : 1 - mT.probability);

    // Active pm-AMM reserves (scaled by sqrt(1-f)) + released cumYes/No excess minus Uniform LVR bleed.
    const activePm = (lEff0 * decayRatio * phi(phiInv(fairProbYes))) / 1e6;
    const pMid = 0.5 * (initialProbYes + fairProbYes);
    const releasedPm = (1 - decayRatio) * ((lEff0 * phi(phiInv(pMid))) / 1e6);
    const pmLvrCost = poolUsdc * uniformDailyLvr * daysElapsed * 0.5;
    const pmAmmValueUsdc = Math.max(0, activePm + releasedPm - pmLvrCost);

    const cpmmTailFactor = 0.25 / Math.max(pMid * (1 - pMid), 0.04);
    const cpmmBase = 2 * Math.sqrt(cpmmK * fairProbYes * (1 - fairProbYes));
    const cpmmValueUsdc = Math.max(0, cpmmBase - poolUsdc * uniformDailyLvr * daysElapsed * cpmmTailFactor);

    const hedgePnl = lpDeltaHedgeUnits * (shockedSpot - params.markPrice);
    const hedgedPmAmmValueUsdc = pmAmmValueUsdc + hedgePnl;
    return {
      spotShockPct,
      shockedSpot,
      fairProbYes,
      pmAmmValueUsdc,
      cpmmValueUsdc,
      hedgedPmAmmValueUsdc,
      pmAmmPnlPct: ((pmAmmValueUsdc - poolUsdc) / poolUsdc) * 100,
      cpmmPnlPct: ((cpmmValueUsdc - poolUsdc) / poolUsdc) * 100,
      hedgedPnlPct: ((hedgedPmAmmValueUsdc - poolUsdc) / poolUsdc) * 100,
      pmVsCpmmUsdc: pmAmmValueUsdc - cpmmValueUsdc,
    };
  });

  return {
    initialPoolUsdc: poolUsdc,
    initialProbYes,
    remainingHours,
    lpDeltaHedgeUnits,
    scenarios,
  };
}

export interface LpBreakevenMetrics {
  poolValueUsdc: number;
  remainingHours: number;
  theoDailyLvrPct: number;
  empNetBleedPctPerDay: number;
  theoDailyLvrUsdc: number;
  empNetBleedUsdc: number;
  reqTurnoverTheo: number;
  reqTurnoverEmp: number;
  reqDailyVolumeEmpUsdc: number;
  currentTurnoverMultiple: number;
  netDailyYieldUsdc: number;
  netDailyYieldPct: number;
  isNetProfitable: boolean;
}

/** Empirical pm-AMM LP fee vs uniform LVR breakeven turnover estimator calibrated on SOL/BTC/ETH 1h data. */
export function computeLpBreakevenMetrics(params: {
  poolValueUsdc: number;
  remainingHours: number;
  swapFeeBps?: number;
  dailyVolumeUsdc?: number;
}): LpBreakevenMetrics {
  const poolUsdc = Math.max(1, params.poolValueUsdc);
  const remHours = Math.max(1, params.remainingHours);
  const feeRate = (params.swapFeeBps ?? 200) / 10_000;
  const estDailyVolUsdc = Math.max(0, params.dailyVolumeUsdc ?? 0);

  const remDays = Math.max(remHours / 24, 1 / 24);
  const theoDailyLvrPct = (1 / (2 * remDays)) * 100;
  const clampedH = Math.min(168, Math.max(24, remHours));
  // Piecewise calibration anchors from 1h SOL/BTC/ETH backtest: 24h=0.7160 (17.90x), 72h=0.7456 (6.21x), 168h=0.7770 (2.78x).
  const empNetRatio =
    clampedH <= 72
      ? 0.716 + ((clampedH - 24) / (72 - 24)) * (0.7456 - 0.716)
      : 0.7456 + ((clampedH - 72) / (168 - 72)) * (0.777 - 0.7456);
  const empNetBleedPctPerDay = feeRate >= 0.015 ? theoDailyLvrPct * empNetRatio : theoDailyLvrPct * 0.95;

  const theoDailyLvrUsdc = (poolUsdc * theoDailyLvrPct) / 100;
  const empNetBleedUsdc = (poolUsdc * empNetBleedPctPerDay) / 100;
  const reqTurnoverTheo = feeRate > 0 ? theoDailyLvrPct / (feeRate * 100) : Infinity;
  const reqTurnoverEmp = feeRate > 0 ? empNetBleedPctPerDay / (feeRate * 100) : Infinity;
  const dailyFeeUsdc = estDailyVolUsdc * feeRate;
  const netDailyYieldUsdc = dailyFeeUsdc - empNetBleedUsdc;

  return {
    poolValueUsdc: poolUsdc,
    remainingHours: remHours,
    theoDailyLvrPct,
    empNetBleedPctPerDay,
    theoDailyLvrUsdc,
    empNetBleedUsdc,
    reqTurnoverTheo,
    reqTurnoverEmp,
    reqDailyVolumeEmpUsdc: poolUsdc * reqTurnoverEmp,
    currentTurnoverMultiple: estDailyVolUsdc / poolUsdc,
    netDailyYieldUsdc,
    netDailyYieldPct: (netDailyYieldUsdc / poolUsdc) * 100,
    isNetProfitable: netDailyYieldUsdc >= 0,
  };
}

export interface PerpHedgeExecutionPlan {
  rebalanceIntervalHours: number;
  pinFreezeHours: number;
  inPinZone: boolean;
  minRebalanceDeadbandUsd: number;
  rawNotionalUsd: number;
  recommendedUnits: number;
  recommendedNotionalUsd: number;
  wasNotionalCapped: boolean;
  hedgeModeLabel: string;
}

/** Generate practical 4h + pin-freeze + 4x notional-capped Perp delta-hedge policy for binary arb trades. */
export function recommendPerpHedgeExecution(params: {
  rawPerpHedgeUnits: number;
  spotPrice: number;
  tokensOutFaceUsdc: number;
  remainingHours: number;
  totalHorizonHours?: number;
}): PerpHedgeExecutionPlan {
  const { rawPerpHedgeUnits, spotPrice, tokensOutFaceUsdc, remainingHours, totalHorizonHours = 72 } = params;
  const notionalUsd = Math.abs(rawPerpHedgeUnits) * spotPrice;
  const pinFreezeHours = Math.max(2, 0.08 * totalHorizonHours);
  const inPinZone = remainingHours <= pinFreezeHours;
  const maxNotionalUsd = totalHorizonHours <= 24 ? Math.max(tokensOutFaceUsdc * 12, 0) : tokensOutFaceUsdc * 4;
  const cappedNotionalUsd = Math.min(notionalUsd, maxNotionalUsd);
  const recommendedUnits = spotPrice > 0 ? Math.sign(rawPerpHedgeUnits) * (cappedNotionalUsd / spotPrice) : 0;

  return {
    rebalanceIntervalHours: 4,
    pinFreezeHours,
    inPinZone,
    minRebalanceDeadbandUsd: tokensOutFaceUsdc * 0.05,
    rawNotionalUsd: notionalUsd,
    recommendedUnits: inPinZone ? 0 : recommendedUnits,
    recommendedNotionalUsd: inPinZone ? 0 : cappedNotionalUsd,
    wasNotionalCapped: notionalUsd > maxNotionalUsd,
    hedgeModeLabel: inPinZone
      ? `PIN_FREEZE (<= ${pinFreezeHours.toFixed(1)}h TTL)`
      : notionalUsd > maxNotionalUsd
        ? "4H_REBAL_CAP_4X"
        : "4H_REBAL_PIN_GUARD",
  };
}
