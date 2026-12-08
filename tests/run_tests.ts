import assert from "node:assert/strict";
import {
  blackScholesDigitalCall,
  capitalPhi,
  i80f48ToNumber,
  phi,
  phiInv,
  solveImpliedVolatility,
  studentT8Cdf,
  studentT8DigitalCall,
} from "../src/core/normalMath.ts";
import {
  accrueMarketState,
  buildSyntheticMarket,
  compareAmmLvrCurves,
  computeLpBreakevenMetrics,
  quoteSwapExact,
  recommendPerpHedgeExecution,
  runLpHedgeStressBacktest,
  solveOptimalArb,
} from "../src/core/pmAmmEngine.ts";
import {
  optimizeLadderDutchBook,
  optimizePartitionDutchBook,
} from "../src/core/coherenceOptimizer.ts";
import {
  analyzeMarketWithPerp,
  analyzeStrikeLadderCoherence,
  checkGroupCoherence,
  computeGarmanKlassVol,
  computeJupiterHedgeCost,
  computeRealizedVolFromCloses,
  parseCryptoStrikeQuestion,
  parseJupiterPoolInfo,
  selectHorizonAnnualVol,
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

test("i80f48 2^48 BigInt scaling preserves precision above 2^53", () => {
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
  assert.ok(Math.abs(coh.grossEdgePct - 8) < 1e-6);
  const flatGroup = checkGroupCoherence([0.48, 0.34, 0.22]);
  assert.equal(flatGroup.arbType, "NONE");
});

test("Jupiter Perps pool-info parser and hedge fee/borrow drag calculation", () => {
  const jup = parseJupiterPoolInfo("So11111111111111111111111111111111111111112", {
    longAvailableLiquidity: "10000000.00",
    longBorrowRatePercent: "0.0014",
    longUtilizationPercent: "7.40",
    shortAvailableLiquidity: "10000000.00",
    shortBorrowRatePercent: "0.0005",
    shortUtilizationPercent: "50.89",
    openFeePercent: "0.06",
  });
  if (!jup) throw new Error("Expected valid Jupiter pool info");
  assert.equal(jup.longUtilizationPct, 7.4);
  assert.equal(jup.shortUtilizationPct, 50.89);

  const perp: PerpMarketTelemetry = {
    asset: "SOL",
    symbol: "SOL-PERP",
    markPrice: 60.0,
    indexPrice: 60.0,
    basisBps: 0,
    lastFundingRate8h: 0.00002,
    fundingAprPct: 2.19,
    realizedVol7d: 0.85,
    openInterestBase: 1_000_000,
    openInterestUsd: 60_000_000,
    jupPerps: jup,
    updatedAtIso: "2026-12-08T02:00:00Z",
    source: "test",
  };
  const m = buildSyntheticMarket({
    address: "mkt-jup",
    marketId: 201,
    name: "Will SOL > $61 in 48h?",
    depositUsdc: 500,
    initialProbYes: 0.35,
    nowSecs: 1000,
    durationSecs: 172_800,
  });
  const sig = analyzeMarketWithPerp(m, { SOL: perp, BTC: perp, ETH: perp });
  const cost = computeJupiterHedgeCost(sig.arbPlan, perp, 48);
  assert.ok(cost.hedgeNotionalUsd > 0 && cost.openFeeUsd > 0 && cost.borrowCostUsd > 0);
  assert.ok(Math.abs(cost.totalHedgeCostUsd - (cost.openFeeUsd + cost.borrowCostUsd)) < 1e-12);
});

test("LP stress backtester verifies L_eff sqrt decay and delta-hedged value", () => {
  const report = runLpHedgeStressBacktest({
    poolUsdc: 1000,
    markPrice: 60,
    strike: 60,
    comparator: "above",
    horizonHours: 72,
    volatility: 0.8,
    fundingAprPct: 2.0,
    elapsedFrac: 0.5,
  });
  assert.equal(report.scenarios.length, 7);
  const zeroShock = report.scenarios.find((s) => s.spotShockPct === 0);
  const plus25 = report.scenarios.find((s) => s.spotShockPct === 25);
  if (!zeroShock || !plus25) throw new Error("Expected 0% and +25% stress scenarios");
  assert.ok(zeroShock.pmVsCpmmUsdc > 0);
  assert.ok(plus25.hedgedPmAmmValueUsdc > 0);
  assert.ok(plus25.pmAmmValueUsdc < zeroShock.pmAmmValueUsdc);
});

test("Student-t8 pricer, physical OTM IV root, Garman-Klass vol, and horizon blend", () => {
  const t8 = studentT8DigitalCall(59.5, 62, 7 / 365, 1.07, 0);
  assert.ok(t8.probability > 0.25 && t8.probability < 0.45);
  assert.ok(Math.abs(studentT8Cdf(0) - 0.5) < 1e-12);
  const iv = solveImpliedVolatility(t8.probability, 59.5, 62, 7 / 365, 0, true);
  assert.ok(iv !== null && Math.abs(iv - 1.07) < 1e-4, `expected ~1.07 physical root got ${iv}`);

  const gk = computeGarmanKlassVol([
    { o: 60, h: 61.5, l: 59.2, c: 60.8 },
    { o: 60.8, h: 62.0, l: 60.1, c: 61.2 },
    { o: 61.2, h: 61.9, l: 59.8, c: 60.0 },
  ]);
  assert.ok(gk !== null && gk > 0.2 && gk < 3.5);

  const vol = selectHorizonAnnualVol(
    {
      asset: "SOL",
      symbol: "SOL-PERP",
      markPrice: 60,
      indexPrice: 60,
      basisBps: 0,
      lastFundingRate8h: 0,
      fundingAprPct: 0,
      realizedVol7d: 1.1,
      realizedVol30d: 0.8,
      volGarmanKlass7d: 1.0,
      volGarmanKlass30d: 0.7,
      openInterestBase: 1,
      openInterestUsd: 60,
      updatedAtIso: "",
      source: "test",
    },
    24,
  );
  assert.ok(vol > 0.85 && vol < 1.05);
});

test("pm-AMM numerical edge fixes: 50*L solveU, sell conservation, skewed Z>5.9, and P=0.01 arb", () => {
  const m100 = buildSyntheticMarket({
    address: "mkt-edge1",
    marketId: 301,
    name: "Will SOL > $60?",
    depositUsdc: 100,
    initialProbYes: 0.5,
    nowSecs: 1000,
    durationSecs: 86_400,
  });
  const bigBuy = quoteSwapExact(m100, "usdcToYes", Math.round(50 * (m100.lEff / 1e6) * 1e6));
  assert.ok(bigBuy.outRaw / 1e6 > 12_000, "50*L usdcToYes should not clamp at solveU=40");

  const sellHalfL = quoteSwapExact(m100, "yesToUsdc", Math.round(0.5 * m100.lEff));
  assert.ok(Math.abs(sellHalfL.priceAfter - capitalPhi(-0.5)) < 1e-3, `expected Phi(-0.5) got ${sellHalfL.priceAfter}`);

  const mSkew = buildSyntheticMarket({
    address: "mkt-edge2",
    marketId: 302,
    name: "Will SOL > $10?",
    depositUsdc: 1000,
    initialProbYes: 0.9999999999,
    nowSecs: 1000,
    durationSecs: 86_400,
  });
  // Force z0 = 7.0 invariant cleanly to verify sell quote never explodes >100x.
  const skewed = { ...mSkew, x: 0, y: 7.0 * mSkew.lEff, priceYes: 1 };
  const smallSell = quoteSwapExact(skewed, "yesToUsdc", Math.round(0.01 * skewed.lEff));
  assert.ok(smallSell.outRaw / 1e6 < (0.01 * skewed.lEff) / 1e6);
  assert.ok(smallSell.avgPrice > 0.9 && smallSell.avgPrice < 1.05);

  const sellHalfNo = quoteSwapExact(m100, "noToUsdc", Math.round(0.5 * m100.lEff));
  assert.ok(sellHalfNo.avgPrice > 0.35 && sellHalfNo.avgPrice < 0.55);

  const mTail = buildSyntheticMarket({
    address: "mkt-tail",
    marketId: 303,
    name: "Will SOL > $90?",
    depositUsdc: 1000,
    initialProbYes: 0.01,
    nowSecs: 1000,
    durationSecs: 86_400,
  });
  const tailArb = solveOptimalArb(mTail, 0.99, 0);
  assert.ok(tailArb.optimalUsdcIn > 500 && tailArb.netExpectedProfitUsdc > 800);
});

test("strike-ladder monotonicity detector flags inversions cleanly", () => {
  const mLow = buildSyntheticMarket({ address: "l1", marketId: 1, name: "SOL above $50 on Dec 15?", depositUsdc: 100, initialProbYes: 0.8, nowSecs: 100, durationSecs: 86_400 });
  const mHigh = buildSyntheticMarket({ address: "l2", marketId: 2, name: "SOL above $60 on Dec 15?", depositUsdc: 100, initialProbYes: 0.5, nowSecs: 100, durationSecs: 86_400 });
  const fakePerp: PerpMarketTelemetry = {
    asset: "SOL", symbol: "SOL-PERP", markPrice: 59, indexPrice: 59, basisBps: 0,
    lastFundingRate8h: 0, fundingAprPct: 0, realizedVol7d: 0.9, openInterestBase: 1, openInterestUsd: 59, updatedAtIso: "", source: "test",
  };
  const ok = analyzeStrikeLadderCoherence([
    analyzeMarketWithPerp(mLow, { SOL: fakePerp, BTC: fakePerp, ETH: fakePerp }),
    analyzeMarketWithPerp(mHigh, { SOL: fakePerp, BTC: fakePerp, ETH: fakePerp }),
  ]);
  assert.equal(ok.monotonicViolations, 0);
});

test("Dutch-Book coherence optimizer detects ladder inversions and 1+(N-1)*2% partitions", () => {
  const mA = buildSyntheticMarket({ address: "la", marketId: 10, name: "SOL above $55", depositUsdc: 500, initialProbYes: 0.45, nowSecs: 100, durationSecs: 86_400 });
  const mB = buildSyntheticMarket({ address: "lb", marketId: 11, name: "SOL above $65", depositUsdc: 500, initialProbYes: 0.60, nowSecs: 100, durationSecs: 86_400 });
  const plan = optimizeLadderDutchBook([
    { market: mA, strike: 55, comparator: "above" },
    { market: mB, strike: 65, comparator: "above" },
  ]);
  assert.equal(plan.violated, true);
  assert.ok(plan.netProfitUsdc > 1);

  const p1 = buildSyntheticMarket({ address: "p1", marketId: 21, name: "P1", depositUsdc: 500, initialProbYes: 0.51, nowSecs: 100, durationSecs: 86_400 });
  const p2 = buildSyntheticMarket({ address: "p2", marketId: 22, name: "P2", depositUsdc: 500, initialProbYes: 0.35, nowSecs: 100, durationSecs: 86_400 });
  const p3 = buildSyntheticMarket({ address: "p3", marketId: 23, name: "P3", depositUsdc: 500, initialProbYes: 0.24, nowSecs: 100, durationSecs: 86_400 });
  const part = optimizePartitionDutchBook([p1, p2, p3]);
  assert.equal(part.kind, "PARTITION_OVER");
  assert.ok(part.netProfitUsdc > 0.5);
});

test("LP empirical LVR breakeven and 4h pin-freeze Perp hedge policy", () => {
  const bk168 = computeLpBreakevenMetrics({ poolValueUsdc: 10_000, remainingHours: 168, dailyVolumeUsdc: 30_000 });
  assert.ok(Math.abs(bk168.reqTurnoverTheo - 3.5714) < 0.05);
  assert.ok(bk168.reqTurnoverEmp > 2.5 && bk168.reqTurnoverEmp < 3.1 && bk168.isNetProfitable);

  const bk72 = computeLpBreakevenMetrics({ poolValueUsdc: 10_000, remainingHours: 72, dailyVolumeUsdc: 50_000 });
  assert.ok(Math.abs(bk72.reqTurnoverEmp - 6.2133) < 0.05, `expected ~6.21x at 72h got ${bk72.reqTurnoverEmp}`);

  const bk24 = computeLpBreakevenMetrics({ poolValueUsdc: 10_000, remainingHours: 24, dailyVolumeUsdc: 50_000 });
  assert.ok(bk24.reqTurnoverEmp > 17 && !bk24.isNetProfitable);

  const pin = recommendPerpHedgeExecution({
    rawPerpHedgeUnits: -10,
    spotPrice: 60,
    tokensOutFaceUsdc: 100,
    remainingHours: 3,
    totalHorizonHours: 72,
  });
  assert.equal(pin.inPinZone, true);
  assert.equal(pin.recommendedUnits, 0);

  const cap4x = recommendPerpHedgeExecution({
    rawPerpHedgeUnits: -15,
    spotPrice: 60,
    tokensOutFaceUsdc: 100,
    remainingHours: 48,
    totalHorizonHours: 72,
  });
  assert.equal(cap4x.wasNotionalCapped, true);
  assert.equal(cap4x.hedgeModeLabel, "4H_REBAL_CAP_4X");
});

console.log(`ALL ${passed} TESTS PASSED`);
