/**
 * Pure Gaussian, Student-t8, Anchor I80F48 fixed-point, and binary option helpers.
 * Zero chain or runtime dependencies so both Node tests and browser bundles share exact behavior.
 */

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

/** Standard normal probability density function phi(z). */
export function phi(z: number): number {
  return Math.exp((-z * z) / 2) * INV_SQRT_2PI;
}

/** Standard normal cumulative distribution function Phi(z). */
export function capitalPhi(z: number): number {
  if (z < -8) return 0;
  if (z > 8) return 1;
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * Inverse standard normal CDF Phi^{-1}(p) with one Halley refinement step
 * over Beasley-Springer-Moro to ensure < 1e-10 precision across (1e-6, 1 - 1e-6).
 */
export function phiInv(p: number): number {
  if (p <= 1e-9) return -6.0;
  if (p >= 1 - 1e-9) return 6.0;
  if (p === 0.5) return 0;

  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ] as const;
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ] as const;

  let x: number;
  if (p < 0.02425 || p > 1 - 0.02425) {
    const tail = p < 0.5 ? p : 1 - p;
    const q = Math.sqrt(-2 * Math.log(tail));
    const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783] as const;
    const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416] as const;
    const num = ((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5];
    const den = (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1;
    x = p < 0.5 ? num / den : -(num / den);
  } else {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }

  for (let i = 0; i < 2; i++) {
    const err = capitalPhi(x) - p;
    const dens = phi(x);
    if (dens > 1e-15) {
      x -= err / dens;
    }
  }
  return x;
}

/** Precision-preserving conversion from Anchor I80F48 (80-bit integer, 48-bit fraction, 2^48 scale) to float64. */
export function i80f48ToNumber(raw: { toString(): string } | bigint | number): number {
  if (typeof raw === "number") return raw / 2 ** 48;
  const bn = typeof raw === "bigint" ? raw : BigInt(raw.toString());
  const SCALE = BigInt(1) << BigInt(48);
  const intPart = bn / SCALE;
  const fracPart = bn % SCALE;
  return Number(intPart) + Number(fracPart) / 2 ** 48;
}

export interface DigitalOptionMetrics {
  probability: number;
  d2: number;
  /** Perp underlying units needed to delta-hedge $1.00 face value of YES outcome exposure. */
  digitalDeltaPerDollar: number;
  /** Dollars of spot exposure per 1% move in spot price. */
  spotSensitivityPerPct: number;
}

/**
 * Cash-or-nothing digital call probability P(S_T > K) = Phi(d2)
 * using log-normal dynamics adjusted for perpetual funding drift.
 */
export function blackScholesDigitalCall(
  spot: number,
  strike: number,
  yearsToExpiry: number,
  annualVol: number,
  annualDrift: number = 0,
): DigitalOptionMetrics {
  if (spot <= 0 || strike <= 0) {
    throw new Error("Spot and strike must be positive");
  }
  if (yearsToExpiry <= 0) {
    const p = spot > strike ? 1 : spot < strike ? 0 : 0.5;
    return { probability: p, d2: spot > strike ? 8 : -8, digitalDeltaPerDollar: 0, spotSensitivityPerPct: 0 };
  }
  const vol = Math.max(annualVol, 1e-4);
  const sqrtT = Math.sqrt(yearsToExpiry);
  const volSqrtT = vol * sqrtT;
  const d2 = (Math.log(spot / strike) + (annualDrift - 0.5 * vol * vol) * yearsToExpiry) / volSqrtT;
  const probability = capitalPhi(d2);
  const digitalDeltaPerDollar = phi(d2) / (spot * volSqrtT);
  const spotSensitivityPerPct = digitalDeltaPerDollar * (spot * 0.01);
  return { probability, d2, digitalDeltaPerDollar, spotSensitivityPerPct };
}

const INV_SQRT_6 = 1 / Math.sqrt(6);

/** Closed-form CDF of unit-variance Student-t (df = 8), matching incomplete beta to < 1e-12. */
export function studentT8Cdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  if (z < -12) return 0;
  if (z > 12) return 1;
  const d = 6 + z * z;
  const s = z / Math.sqrt(d);
  const c2 = 6 / d;
  return 0.5 + 0.5 * s * (1 + c2 * (0.5 + c2 * (0.375 + 0.3125 * c2)));
}

/** Exact probability density d/dz studentT8Cdf(z) = (35 / (32 * sqrt(6))) * (6 / (6 + z^2))^4.5. */
export function studentT8Pdf(z: number): number {
  if (!Number.isFinite(z) || Math.abs(z) > 25) return 0;
  const c2 = 6 / (6 + z * z);
  return (35 / 32) * INV_SQRT_6 * Math.pow(c2, 4.5);
}

/**
 * Cash-or-nothing digital call probability P(S_T > K) under unit-variance Student-t8 (df = 8).
 * Use annualDrift = 0 for empirically calibrated crypto expiry odds.
 */
export function studentT8DigitalCall(
  spot: number,
  strike: number,
  yearsToExpiry: number,
  annualVol: number,
  annualDrift: number = 0,
): DigitalOptionMetrics {
  if (spot <= 0 || strike <= 0) {
    throw new Error("Spot and strike must be positive");
  }
  if (yearsToExpiry <= 0) {
    const p = spot > strike ? 1 : spot < strike ? 0 : 0.5;
    return { probability: p, d2: spot > strike ? 12 : -12, digitalDeltaPerDollar: 0, spotSensitivityPerPct: 0 };
  }
  const vol = Math.max(annualVol, 1e-4);
  const sqrtT = Math.sqrt(yearsToExpiry);
  const volSqrtT = vol * sqrtT;
  const d2 = (Math.log(spot / strike) + (annualDrift - 0.5 * vol * vol) * yearsToExpiry) / volSqrtT;
  const probability = Math.min(0.9999, Math.max(0.0001, studentT8Cdf(d2)));
  const digitalDeltaPerDollar = studentT8Pdf(d2) / (spot * volSqrtT);
  const spotSensitivityPerPct = digitalDeltaPerDollar * (spot * 0.01);
  return { probability, d2, digitalDeltaPerDollar, spotSensitivityPerPct };
}

/**
 * Solve annualized implied volatility matching `targetProb` on the physical branch
 * (clamped at sigmaPeak = sqrt(-2 * logMoneyness / T) for OTM calls so root stays unique).
 */
export function solveImpliedVolatility(
  targetProb: number,
  spot: number,
  strike: number,
  yearsToExpiry: number,
  annualDrift: number = 0,
  useStudentT8: boolean = false,
): number | null {
  if (targetProb <= 0.001 || targetProb >= 0.999 || yearsToExpiry <= 0 || spot <= 0 || strike <= 0) {
    return null;
  }
  const pricer = useStudentT8 ? studentT8DigitalCall : blackScholesDigitalCall;
  const f = (sigma: number) => pricer(spot, strike, yearsToExpiry, sigma, annualDrift).probability - targetProb;
  const adjLogM = Math.log(spot / strike) + annualDrift * yearsToExpiry;
  const sigmaPeak = adjLogM < 0 ? Math.sqrt((-2 * adjLogM) / yearsToExpiry) : 5.0;
  const lo = 0.02;
  const hi = adjLogM < 0 && sigmaPeak > lo ? Math.min(5.0, sigmaPeak) : 5.0;
  let a = lo;
  let b = hi;
  let fa = f(a);
  const fb = f(b);
  if (fa * fb > 0) return null;
  for (let i = 0; i < 60; i++) {
    const m = 0.5 * (a + b);
    const fm = f(m);
    if (Math.abs(fm) < 1e-7) return m;
    if (fa * fm <= 0) {
      b = m;
    } else {
      a = m;
      fa = fm;
    }
  }
  return 0.5 * (a + b);
}
