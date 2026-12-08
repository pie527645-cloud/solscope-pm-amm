/**
 * Perpetual futures fair-value engine: computes 7-day realized volatility,
 * annualized funding rate, implied digital probability Phi(d2), and multi-outcome group coherence.
 */

import { blackScholesDigitalCall, solveImpliedVolatility } from "./normalMath.ts";
import { solveOptimalArb, type AccruedMarketState, type OptimalArbPlan } from "./pmAmmEngine.ts";

export type CryptoAsset = "SOL" | "BTC" | "ETH";

export interface PerpMarketTelemetry {
  asset: CryptoAsset;
  symbol: string;
  markPrice: number;
  indexPrice: number;
  basisBps: number;
  lastFundingRate8h: number;
  fundingAprPct: number;
  realizedVol7d: number;
  openInterestBase: number;
  openInterestUsd: number;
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
  const drift = annualizeFundingRate(perp.lastFundingRate8h);
  const metrics = blackScholesDigitalCall(perp.markPrice, spec.strike, yearsLeft, perp.realizedVol7d, drift);
  const fairProbYes = spec.comparator === "above" ? metrics.probability : 1 - metrics.probability;
  const probForAbove = spec.comparator === "above" ? market.priceYes : 1 - market.priceYes;
  const impliedVol = solveImpliedVolatility(probForAbove, perp.markPrice, spec.strike, yearsLeft, drift);
  const deltaSign = spec.comparator === "above" ? 1 : -1;

  return {
    market,
    strikeSpec: spec,
    perp,
    fairProbYes,
    impliedVol,
    volSpreadPct: impliedVol !== null ? (impliedVol - perp.realizedVol7d) * 100 : null,
    arbPlan: solveOptimalArb(market, fairProbYes, deltaSign * metrics.digitalDeltaPerDollar),
  };
}

/** Measure probability coherence Sum(p_i) across a multi-outcome pm-AMM group. */
export function checkGroupCoherence(legPrices: number[]): GroupCoherenceReport {
  if (legPrices.length === 0) {
    return { sumProbabilities: 0, driftPct: 0, arbType: "NONE", grossEdgePct: 0 };
  }
  const sum = legPrices.reduce((a, b) => a + b, 0);
  const driftPct = Math.abs(sum - 1) * 100;
  // Buying all YES legs costs Sum(p_i) (+2% fee if via USDC), selling/redeeming pays 1.00.
  const arbType = sum > 1.02 ? "OVERROUND_SELL_SET" : sum < 0.98 ? "UNDERROUND_BUY_SET" : "NONE";
  const grossEdgePct = arbType === "NONE" ? 0 : Math.max(0, driftPct - 2.0);
  return { sumProbabilities: sum, driftPct, arbType, grossEdgePct };
}
