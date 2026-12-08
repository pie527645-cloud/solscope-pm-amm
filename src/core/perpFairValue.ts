/**
 * Perpetual futures fair-value engine: computes 7d/30d Close+Garman-Klass realized volatility,
 * horizon-weighted annualized volatility, Student-t8 (nu=8) implied digital probability
 * (zero funding drift), Jupiter Perps hedge costs, and multi-outcome group coherence.
 */

import { solveImpliedVolatility, studentT8DigitalCall } from "./normalMath.ts";
import { solveOptimalArb, type AccruedMarketState, type OptimalArbPlan } from "./pmAmmEngine.ts";

export type CryptoAsset = "SOL" | "BTC" | "ETH";

export interface JupiterPerpsPoolInfo {
  mint: string;
  longUtilizationPct: number;
  shortUtilizationPct: number;
  longBorrowRateHrPct: number;
  shortBorrowRateHrPct: number;
  longAvailableUsd: number;
  shortAvailableUsd: number;
  openFeePct: number;
  volume24hUsd?: number;
  source: string;
}

export interface HedgeExecutionCost {
  hedgeNotionalUsd: number;
  openFeeUsd: number;
  borrowCostUsd: number;
  totalHedgeCostUsd: number;
  netAfterHedgeEvUsd: number;
}

export interface JupiterSpotInfo {
  usdPrice: number;
  solanaLiquidityUsd: number;
  change24hPct: number;
  blockId: number;
  source: string;
}

export interface OhlcBar {
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface PhoenixPerpsInfo {
  markPrice: number;
  fundingAprPct: number;
  dayVolumeUsd: number;
  openInterestUsd: number;
}

export interface PerpMarketTelemetry {
  asset: CryptoAsset;
  symbol: string;
  markPrice: number;
  indexPrice: number;
  basisBps: number;
  lastFundingRate8h: number;
  fundingAprPct: number;
  realizedVol7d: number;
  realizedVol30d?: number;
  volGarmanKlass7d?: number;
  volGarmanKlass30d?: number;
  openInterestBase: number;
  openInterestUsd: number;
  jupPerps?: JupiterPerpsPoolInfo | null;
  jupSpot?: JupiterSpotInfo | null;
  phoenixPerps?: PhoenixPerpsInfo | null;
  updatedAtIso: string;
  source: string;
}

export interface ParsedStrikeSpec {
  asset: CryptoAsset;
  comparator: "above" | "below";
  strike: number;
}

export interface UnifiedSignal {
  market: AccruedMarketState;
  strikeSpec: ParsedStrikeSpec | null;
  perp: PerpMarketTelemetry | null;
  fairProbYes: number;
  impliedVol: number | null;
  volSpreadPct: number | null;
  arbPlan: OptimalArbPlan;
}

export interface GroupCoherenceReport {
  sumProbabilities: number;
  driftPct: number;
  arbType: "NONE" | "OVERROUND_SELL_SET" | "UNDERROUND_BUY_SET";
  grossEdgePct: number;
}

export interface LadderCoherenceSummary {
  label: string;
  checkedLegs: number;
  monotonicViolations: number;
  maxDeviationPct: number;
  topBottomSpreadPct: number;
}

/** Check strike monotonicity across same-asset/comparator/expiry ladders. */
export function analyzeStrikeLadderCoherence(signals: UnifiedSignal[]): LadderCoherenceSummary {
  const buckets = new Map<string, Array<{ strike: number; prob: number; comp: "above" | "below" }>>();
  for (const s of signals) {
    if (!s.strikeSpec) continue;
    const dateTag = new Date(s.market.endTs * 1000).toISOString().slice(5, 10);
    const arrow = s.strikeSpec.comparator === "above" ? ">" : "<";
    const key = `${s.strikeSpec.asset} ${arrow} (${dateTag})`;
    const arr = buckets.get(key) ?? [];
    arr.push({ strike: s.strikeSpec.strike, prob: s.market.priceYes, comp: s.strikeSpec.comparator });
    buckets.set(key, arr);
  }
  let bestKey = "Strike Ladder";
  let bestArr: Array<{ strike: number; prob: number; comp: "above" | "below" }> = [];
  for (const [k, v] of buckets.entries()) {
    if (v.length > bestArr.length) {
      bestKey = k;
      bestArr = v;
    }
  }
  if (bestArr.length < 2) {
    return {
      label: "Single-leg markets",
      checkedLegs: bestArr.length,
      monotonicViolations: 0,
      maxDeviationPct: 0,
      topBottomSpreadPct: 0,
    };
  }
  const sorted = [...bestArr].sort((a, b) => a.strike - b.strike);
  let violations = 0;
  let maxDev = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    // For "above", higher strike must have lower or equal P; for "below", higher strike must have higher or equal P.
    const diff = prev.comp === "above" ? curr.prob - prev.prob : prev.prob - curr.prob;
    if (diff > 0.005) {
      violations++;
      maxDev = Math.max(maxDev, diff * 100);
    }
  }
  const firstProb = sorted[0]!.prob;
  const lastProb = sorted[sorted.length - 1]!.prob;
  return {
    label: bestKey,
    checkedLegs: sorted.length,
    monotonicViolations: violations,
    maxDeviationPct: maxDev,
    topBottomSpreadPct: Math.abs(firstProb - lastProb) * 100,
  };
}

const HOURS_PER_YEAR = 8760;

/** Compute annualized log-return realized volatility from ordered hourly close prices. */
export function computeRealizedVolFromCloses(closes: number[]): number {
  if (closes.length < 3) return 0.65;
  const logReturns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1];
    const curr = closes[i];
    if (prev !== undefined && curr !== undefined && prev > 0 && curr > 0) {
      logReturns.push(Math.log(curr / prev));
    }
  }
  if (logReturns.length < 2) return 0.65;
  const mean = logReturns.reduce((a, b) => a + b, 0) / logReturns.length;
  const variance = logReturns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (logReturns.length - 1);
  return Math.max(0.05, Math.min(3.5, Math.sqrt(variance * HOURS_PER_YEAR)));
}

/** Compute annualized Garman-Klass range-based realized volatility from ordered hourly OHLC bars. */
export function computeGarmanKlassVol(candles: OhlcBar[]): number | null {
  if (candles.length < 2) return null;
  const ln2Coeff = 2 * Math.LN2 - 1;
  let sumVar = 0;
  let count = 0;
  for (const bar of candles) {
    if (!(bar.o > 0 && bar.h > 0 && bar.l > 0 && bar.c > 0)) continue;
    const hi = Math.max(bar.h, bar.l);
    const lo = Math.min(bar.h, bar.l);
    const hl = Math.log(hi / lo);
    const co = Math.log(bar.c / bar.o);
    sumVar += Math.max(1e-10, 0.5 * hl * hl - ln2Coeff * co * co);
    count++;
  }
  if (count < 2) return null;
  return Math.max(0.05, Math.min(3.5, Math.sqrt((sumVar / count) * HOURS_PER_YEAR)));
}

/** Blend 7d/30d Close + Garman-Klass vol using expiry-horizon weights (empirical M7 estimator). */
export function selectHorizonAnnualVol(perp: PerpMarketTelemetry, hoursLeft: number): number {
  const wFast = hoursLeft <= 24 ? 0.65 : hoursLeft <= 72 ? 0.5 : 0.35;
  const close30 = perp.realizedVol30d ?? perp.realizedVol7d;
  const closeBlend = wFast * perp.realizedVol7d + (1 - wFast) * close30;
  if (perp.volGarmanKlass7d && perp.volGarmanKlass30d) {
    const gkBlend = wFast * perp.volGarmanKlass7d + (1 - wFast) * perp.volGarmanKlass30d;
    return 0.5 * closeBlend + 0.5 * gkBlend;
  }
  if (perp.volGarmanKlass7d) {
    return 0.5 * closeBlend + 0.5 * perp.volGarmanKlass7d;
  }
  return closeBlend;
}

/** Convert 8-hour perpetual funding rate (e.g. 0.0001 = 1 bp / 8h) to annualized fraction. */
export function annualizeFundingRate(rate8h: number): number {
  return rate8h * 3 * 365;
}

/** Parse strike specs from market titles such as "Will SOL > $65 by Dec 15?" or "BTC below $45,000". */
export function parseCryptoStrikeQuestion(name: string): ParsedStrikeSpec | null {
  const upper = name.toUpperCase();
  let asset: CryptoAsset | null = null;
  if (/\bSOL(?:ANA)?\b/.test(upper)) asset = "SOL";
  else if (/\bBTC\b|\bBITCOIN\b/.test(upper)) asset = "BTC";
  else if (/\bETH(?:EREUM)?\b/.test(upper)) asset = "ETH";
  if (!asset) return null;

  const isBelow = /\b(BELOW|UNDER|<|DROP TO|FALL BELOW)\b/.test(upper);
  const comparator: "above" | "below" = isBelow ? "below" : "above";
  const strikeMatch = name.match(/(?:\$|>|<|above|below|over|under|at)\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*([kK])?/i);
  if (!strikeMatch || !strikeMatch[1]) return null;
  let strike = Number(strikeMatch[1].replace(/,/g, ""));
  if (!Number.isFinite(strike) || strike <= 0) return null;
  if (strikeMatch[2]) strike *= 1000;
  return { asset, comparator, strike };
}

/** Combine an accrued pm-AMM market with live Perp telemetry to price fair YES odds, implied vol, and optimal trade/hedge. */
export function analyzeMarketWithPerp(
  market: AccruedMarketState,
  telemetries: Record<CryptoAsset, PerpMarketTelemetry>,
  overrideSpec?: ParsedStrikeSpec | null,
): UnifiedSignal {
  const spec = overrideSpec !== undefined ? overrideSpec : parseCryptoStrikeQuestion(market.name);
  if (!spec) {
    return {
      market,
      strikeSpec: null,
      perp: null,
      fairProbYes: market.priceYes,
      impliedVol: null,
      volSpreadPct: null,
      arbPlan: solveOptimalArb(market, market.priceYes, 0),
    };
  }

  const perp = telemetries[spec.asset];
  const yearsLeft = Math.max(market.secondsLeft, 60) / (365 * 86_400);
  const hoursLeft = Math.max(market.secondsLeft, 60) / 3600;
  const modelVol = selectHorizonAnnualVol(perp, hoursLeft);
  const metrics = studentT8DigitalCall(perp.markPrice, spec.strike, yearsLeft, modelVol, 0);
  const fairProbYes = spec.comparator === "above" ? metrics.probability : 1 - metrics.probability;
  const probForAbove = spec.comparator === "above" ? market.priceYes : 1 - market.priceYes;
  const impliedVol = solveImpliedVolatility(probForAbove, perp.markPrice, spec.strike, yearsLeft, 0, true);
  const deltaSign = spec.comparator === "above" ? 1 : -1;

  return {
    market,
    strikeSpec: spec,
    perp,
    fairProbYes,
    impliedVol,
    volSpreadPct: impliedVol !== null ? (impliedVol - modelVol) * 100 : null,
    arbPlan: solveOptimalArb(market, fairProbYes, deltaSign * metrics.digitalDeltaPerDollar),
  };
}

/** Measure probability coherence Sum(p_i) across an exclusive multi-outcome pm-AMM group. */
export function checkGroupCoherence(legPrices: number[]): GroupCoherenceReport {
  if (legPrices.length === 0) {
    return { sumProbabilities: 0, driftPct: 0, arbType: "NONE", grossEdgePct: 0 };
  }
  const sum = legPrices.reduce((a, b) => a + b, 0);
  const driftPct = Math.abs(sum - 1) * 100;
  // Underround buys N YES legs (2% fee = 1.00 - 0.02); overround buys N NO legs paying (N - 1) + 0.02 * (N - 1) after 2% fees.
  const overThreshold = 1 + Math.max(0, legPrices.length - 1) * 0.02;
  const arbType = sum > overThreshold ? "OVERROUND_SELL_SET" : sum < 0.98 ? "UNDERROUND_BUY_SET" : "NONE";
  const feeBandPct = arbType === "OVERROUND_SELL_SET" ? Math.max(0, legPrices.length - 1) * 2.0 : 2.0;
  const grossEdgePct = arbType === "NONE" ? 0 : Math.max(0, driftPct - feeBandPct);
  return { sumProbabilities: sum, driftPct, arbType, grossEdgePct };
}

/** Parse raw JSON response from https://perps-api.jup.ag/v1/pool-info?mint=... */
export function parseJupiterPoolInfo(
  mint: string,
  raw: unknown,
  source = "jupiter-perps-live",
): JupiterPerpsPoolInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const longUtil = Number(r.longUtilizationPercent);
  const shortUtil = Number(r.shortUtilizationPercent);
  const longBorrow = Number(r.longBorrowRatePercent);
  const shortBorrow = Number(r.shortBorrowRatePercent);
  const longAvail = Number(r.longAvailableLiquidity);
  const shortAvail = Number(r.shortAvailableLiquidity);
  const openFee = Number(r.openFeePercent);
  if (
    ![longUtil, shortUtil, longBorrow, shortBorrow, longAvail, shortAvail, openFee].every((v) =>
      Number.isFinite(v) && v >= 0,
    )
  ) {
    return null;
  }
  return {
    mint,
    longUtilizationPct: longUtil,
    shortUtilizationPct: shortUtil,
    longBorrowRateHrPct: longBorrow,
    shortBorrowRateHrPct: shortBorrow,
    longAvailableUsd: longAvail,
    shortAvailableUsd: shortAvail,
    openFeePct: openFee,
    source,
  };
}

/** Estimate Solana Jupiter Perps open fee and borrow drag for an arb delta hedge. */
export function computeJupiterHedgeCost(
  arb: OptimalArbPlan,
  perp: PerpMarketTelemetry | null,
  hoursLeft: number,
): HedgeExecutionCost {
  if (!perp || Math.abs(arb.perpHedgeUnits) <= 1e-8 || perp.markPrice <= 0) {
    return {
      hedgeNotionalUsd: 0,
      openFeeUsd: 0,
      borrowCostUsd: 0,
      totalHedgeCostUsd: 0,
      netAfterHedgeEvUsd: arb.netExpectedProfitUsdc,
    };
  }
  const hedgeNotionalUsd = Math.abs(arb.perpHedgeUnits) * perp.markPrice;
  const isLong = arb.perpHedgeUnits > 0;
  const openFeePct = perp.jupPerps?.openFeePct ?? 0.06;
  const borrowHrPct = isLong
    ? (perp.jupPerps?.longBorrowRateHrPct ?? 0.0014)
    : (perp.jupPerps?.shortBorrowRateHrPct ?? 0.0005);
  const openFeeUsd = hedgeNotionalUsd * (openFeePct / 100);
  const borrowCostUsd = hedgeNotionalUsd * (borrowHrPct / 100) * Math.max(0, hoursLeft);
  const totalHedgeCostUsd = openFeeUsd + borrowCostUsd;
  return {
    hedgeNotionalUsd,
    openFeeUsd,
    borrowCostUsd,
    totalHedgeCostUsd,
    netAfterHedgeEvUsd: arb.netExpectedProfitUsdc - totalHedgeCostUsd,
  };
}
