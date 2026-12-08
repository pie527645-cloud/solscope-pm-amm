import assert from "node:assert/strict";
import {
  blackScholesDigitalCall,
  capitalPhi,
  i80f48ToNumber,
  phi,
  phiInv,
  solveImpliedVolatility,
} from "../src/core/normalMath.ts";
import {
  accrueMarketState,
  buildSyntheticMarket,
  compareAmmLvrCurves,
  quoteSwapExact,
  solveOptimalArb,
} from "../src/core/pmAmmEngine.ts";
import {
  analyzeMarketWithPerp,
  checkGroupCoherence,
  computeRealizedVolFromCloses,
  parseCryptoStrikeQuestion,
  type PerpMarketTelemetry,
} from "../src/core/perpFairValue.ts";

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

test("normal CDF / inverse CDF roundtrip precision", () => {
  for (const p of [0.02, 0.1, 0.25, 0.5, 0.73, 0.9, 0.985]) {
    const z = phiInv(p);
    const back = capitalPhi(z);
    assert.ok(Math.abs(back - p) < 1e-7, `roundtrip mismatch for ${p}: got ${back}`);
  }
  assert.ok(Math.abs(phi(0) - 1 / Math.sqrt(2 * Math.PI)) < 1e-12);
});

test("i80f48 Q64.64 BigInt scaling preserves precision above 2^53", () => {
  const raw = BigInt("1000000000") * (BigInt(1) << BigInt(48)) + (BigInt(1) << BigInt(47));
  const val = i80f48ToNumber(raw);
  assert.ok(Math.abs(val - 1_000_000_000.5) < 1e-3);
});

test("Black-Scholes digital probability & implied vol inversion", () => {
  const m = blackScholesDigitalCall(60, 65, 7 / 365, 0.75, 0.05);
  assert.ok(m.probability > 0.15 && m.probability < 0.45);
  assert.ok(m.digitalDeltaPerDollar > 0);
  const imp = solveImpliedVolatility(m.probability, 60, 65, 7 / 365, 0.05);
  assert.ok(imp !== null && Math.abs(imp - 0.75) < 1e-4, `expected ~0.75 got ${imp}`);
});

test("pm-AMM accrual decay scales liquidity by sqrt(T - t) without changing midpoint price", () => {
  const m = buildSyntheticMarket({
    address: "mkt1",
    marketId: 101,
    name: "Will SOL > $65 by Friday?",
    depositUsdc: 200,
    initialProbYes: 0.5,
    nowSecs: 1000,
    durationSecs: 4000,
  });
  const SCALE = BigInt(1) << BigInt(48);
  const accrued = accrueMarketState(
    {
      address: m.address,
      marketId: m.marketId,
      name: m.name,
      startTs: 1000,
      endTs: 5000,
      lastAccrualTs: 1000,
      lZeroRaw: BigInt(Math.round(m.lZero)) * SCALE,
      reserveYesRaw: BigInt(Math.round(m.x)) * SCALE,
      reserveNoRaw: BigInt(Math.round(m.y)) * SCALE,
      totalLpSharesRaw: BigInt(200_000_000),
      resolved: false,
      winningSide: 0,
      initialPriceBps: 5000,
    },
    4000, // 1000s remaining vs 4000s original -> sqrt(1/4) = 0.5x liquidity
  );
  assert.ok(Math.abs(accrued.lEff / m.lEff - 0.5) < 0.01);
  assert.ok(Math.abs(accrued.priceYes - 0.5) < 0.01);
});

test("pm-AMM 6 swap directions enforce 2% USDC fee and 0% YES<->NO fee", () => {
  const m = buildSyntheticMarket({
    address: "mkt2",
    marketId: 102,
    name: "BTC above $48,000?",
    depositUsdc: 1000,
    initialProbYes: 0.45,
    nowSecs: 1000,
    durationSecs: 86_400,
  });
  const buyYes = quoteSwapExact(m, "usdcToYes", 20_000_000);
  assert.equal(buyYes.feeRaw, 400_000); // exact 2% fee on 20 USDC
  assert.ok(buyYes.outRaw > 20_000_000); // buying <50% outcome yields >1 token per $1
  assert.ok(buyYes.priceAfter > m.priceYes);

  const buyNo = quoteSwapExact(m, "usdcToNo", 20_000_000);
  assert.equal(buyNo.feeRaw, 400_000);
  assert.ok(buyNo.priceAfter < m.priceYes);

  const yesToUsdc = quoteSwapExact(m, "yesToUsdc", 20_000_000);
  assert.ok(yesToUsdc.feeRaw > 0 && yesToUsdc.outRaw > 0 && yesToUsdc.priceAfter < m.priceYes);

  const noToUsdc = quoteSwapExact(m, "noToUsdc", 20_000_000);
  assert.ok(noToUsdc.feeRaw > 0 && noToUsdc.outRaw > 0 && noToUsdc.priceAfter > m.priceYes);

  const yesToNo = quoteSwapExact(m, "yesToNo", 10_000_000);
  assert.equal(yesToNo.feeRaw, 0);
  assert.ok(yesToNo.outRaw > 0 && yesToNo.priceAfter < m.priceYes);

  const noToYes = quoteSwapExact(m, "noToYes", 10_000_000);
  assert.equal(noToYes.feeRaw, 0);
  assert.ok(noToYes.outRaw > 0 && noToYes.priceAfter > m.priceYes);
});

test("optimal arb solver skips trades inside 2% fee band and maximizes EV outside it", () => {
  const m = buildSyntheticMarket({
    address: "mkt3",
    marketId: 103,
    name: "Will SOL > $60 within 48h?",
    depositUsdc: 500,
    initialProbYes: 0.45,
    nowSecs: 1000,
    durationSecs: 172_800,
  });
  const noEdge = solveOptimalArb(m, 0.455, 0.05);
  assert.equal(noEdge.action, "NO_EDGE");
  assert.equal(noEdge.optimalUsdcIn, 0);

  const bigEdge = solveOptimalArb(m, 0.65, 0.05);
  assert.equal(bigEdge.action, "BUY_YES");
  assert.ok(bigEdge.optimalUsdcIn > 5);
  assert.ok(bigEdge.netExpectedProfitUsdc > 1);
  assert.ok(bigEdge.postTradePriceYes < 0.65 && bigEdge.postTradePriceYes > 0.45);
  assert.ok(bigEdge.perpHedgeUnits < 0); // short Perp delta when long YES call

  // Verify EV(q*) >= neighboring budgets
  const qOptRaw = Math.round(bigEdge.optimalUsdcIn * 1e6);
  const qHalf = quoteSwapExact(m, "usdcToYes", Math.round(qOptRaw * 0.5));
  const evHalf = 0.65 * (qHalf.outRaw / 1e6) - bigEdge.optimalUsdcIn * 0.5;
  assert.ok(bigEdge.netExpectedProfitUsdc >= evHalf - 1e-4);
});

test("LVR benchmark proves uniform pm-AMM bleed vs CPMM tail explosion", () => {
  const rows = compareAmmLvrCurves(1000, 48);
  assert.equal(rows.length, 9);
  const p10 = rows[0];
  const p50 = rows[4];
  if (!p10 || !p50) throw new Error("Expected benchmark rows at indices 0 and 4");
  assert.ok(Math.abs(p10.pmAmmDailyLvrPct - p50.pmAmmDailyLvrPct) < 1e-9);
  assert.ok(p10.cpmmDailyLvrPct > p50.cpmmDailyLvrPct * 2.5);
});

test("strike parser, realized vol, Perp analyzer, and group coherence", () => {
  const parsed1 = parseCryptoStrikeQuestion("Will SOL > $64.50 by Dec 15?");
  assert.deepEqual(parsed1, { asset: "SOL", comparator: "above", strike: 64.5 });
  const parsed2 = parseCryptoStrikeQuestion("BTC below $45k before Friday");
  assert.deepEqual(parsed2, { asset: "BTC", comparator: "below", strike: 45_000 });

  const closes = [58, 59, 58.4, 60.1, 61.0, 59.8, 60.5];
  const rv = computeRealizedVolFromCloses(closes);
  assert.ok(rv > 0.2 && rv < 3.5);

  const m = buildSyntheticMarket({
    address: "mkt4",
    marketId: 104,
    name: "Will SOL > $59 in 72h?",
    depositUsdc: 300,
    initialProbYes: 0.35,
    nowSecs: 1000,
    durationSecs: 259_200,
  });
  const fakePerp: PerpMarketTelemetry = {
    asset: "SOL",
    symbol: "SOL-PERP",
    markPrice: 60.0,
    indexPrice: 60.0,
    basisBps: 0,
    lastFundingRate8h: 0.0001,
    fundingAprPct: 10.95,
    realizedVol7d: 0.7,
    openInterestBase: 1_000_000,
    openInterestUsd: 60_000_000,
    updatedAtIso: "2026-12-08T02:00:00Z",
    source: "test",
  };
  const sig = analyzeMarketWithPerp(m, { SOL: fakePerp, BTC: fakePerp, ETH: fakePerp });
  assert.ok(sig.fairProbYes > 0.5);
  assert.equal(sig.arbPlan.action, "BUY_YES");

  const coh = checkGroupCoherence([0.52, 0.38, 0.22]);
  assert.equal(coh.arbType, "OVERROUND_SELL_SET");
  assert.ok(Math.abs(coh.driftPct - 12) < 1e-6);
});

console.log(`ALL ${passed} TESTS PASSED`);
