import { capitalPhi, phi } from "./normalMath.ts";
import { SWAP_FEE_BPS, quoteSwapExact, type AccruedMarketState, type SwapDirection } from "./pmAmmEngine.ts";

export interface LadderLeg { market: AccruedMarketState; strike: number; comparator: "above" | "below"; }
export interface BundleOrder { marketId: number; name: string; direction: SwapDirection; usdcIn: number; tokensOut: number; avgPrice: number; postProbYes: number; }
export interface DutchBookPlan {
  kind: "MONOTONE_PAIR" | "LADDER_MULTI" | "CROSS_COMPLEMENT" | "PARTITION_UNDER" | "PARTITION_OVER" | "NONE";
  violated: boolean; guaranteedFloorUsdc: number; totalCostUsdc: number; netProfitUsdc: number; roiPct: number;
  expectedBonusUsdc: number; orders: BundleOrder[]; bucketDensities?: number[]; notes: string;
}

const TAU = SWAP_FEE_BPS / 10_000, INV_1M_TAU = 1 / (1 - TAU);
const clip = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
const activeOk = (m: AccruedMarketState): boolean => !m.expired && !m.resolved && m.lEff > 0;
const resCost = (u: number, isYes: boolean): number => (isYes ? u * capitalPhi(u) + phi(u) : phi(u) - u * capitalPhi(-u));
const swapCostUsdc = (L: number, u0: number, q: number, isYes: boolean): number =>
  q <= 0 ? 0 : ((L * (resCost(clip(u0 + (isYes ? q : -q) / L, -5.85, 5.85), isYes) - resCost(u0, isYes))) / 1e6) * INV_1M_TAU;
const shareCap = (L: number, u0: number, isYes: boolean): number => Math.max(0, L * (isYes ? 5.85 - u0 : u0 + 5.85));
const emptyPlan = (notes: string, bucketDensities?: number[]): DutchBookPlan =>
  ({ kind: "NONE", violated: false, guaranteedFloorUsdc: 0, totalCostUsdc: 0, netProfitUsdc: 0, roiPct: 0, expectedBonusUsdc: 0, orders: [], bucketDensities, notes });

function verifyOrders(legs: Array<{ m: AccruedMarketState; dir: SwapDirection; qShares: number; idx?: number }>, floorFn: (outs: Map<number, { y: number; n: number }>) => number): DutchBookPlan | null {
  const orders: BundleOrder[] = [], byIdx = new Map<number, { y: number; n: number }>();
  let totRaw = 0;
  for (let k = 0; k < legs.length; k++) {
    const { m, dir, qShares, idx = k } = legs[k]!;
    if (qShares <= 0) continue;
    const rawIn = Math.ceil(swapCostUsdc(m.lEff, (m.y - m.x) / m.lEff, qShares, dir === "usdcToYes") * 1e6);
    if (rawIn <= 0) continue;
    const quote = quoteSwapExact(m, dir, rawIn);
    if (quote.outRaw <= 0) return null;
    totRaw += rawIn;
    const slot = byIdx.get(idx) ?? { y: 0, n: 0 };
    if (dir === "usdcToYes") slot.y += quote.outRaw / 1e6; else slot.n += quote.outRaw / 1e6;
    byIdx.set(idx, slot);
    orders.push({ marketId: m.marketId, name: m.name, direction: dir, usdcIn: rawIn / 1e6, tokensOut: quote.outRaw / 1e6, avgPrice: rawIn / quote.outRaw, postProbYes: quote.priceAfter });
  }
  const floor = floorFn(byIdx), cost = totRaw / 1e6, net = floor - cost;
  if (!orders.length || net <= 1e-4) return null;
  return { kind: "MONOTONE_PAIR", violated: true, guaranteedFloorUsdc: floor, totalCostUsdc: cost, netProfitUsdc: net, roiPct: (net / cost) * 100, expectedBonusUsdc: 0, orders, notes: "Verified via exact quoteSwapExact 6-dec math." };
}

export function solvePairDutchBook(mA: AccruedMarketState, dirA: SwapDirection, mB: AccruedMarketState, dirB: SwapDirection): DutchBookPlan | null {
  if (!activeOk(mA) || !activeOk(mB)) return null;
  const yA = dirA === "usdcToYes", yB = dirB === "usdcToYes";
  if ((yA ? mA.priceYes : 1 - mA.priceYes) + (yB ? mB.priceYes : 1 - mB.priceYes) >= 1 - TAU - 1e-6) return null;
  const uA0 = (mA.y - mA.x) / mA.lEff, uB0 = (mB.y - mB.x) / mB.lEff;
  let lo = 0, hi = Math.min(shareCap(mA.lEff, uA0, yA), shareCap(mB.lEff, uB0, yB));
  for (let i = 0; i < 48; i++) {
    const mid = 0.5 * (lo + hi), pA = capitalPhi(uA0 + (yA ? mid : -mid) / mA.lEff), pB = capitalPhi(uB0 + (yB ? mid : -mid) / mB.lEff);
    if ((yA ? pA : 1 - pA) + (yB ? pB : 1 - pB) < 1 - TAU) lo = mid; else hi = mid;
  }
  return verifyOrders([{ m: mA, dir: dirA, qShares: lo }, { m: mB, dir: dirB, qShares: lo }], (mp) => Math.min(...[...mp.values()].map((v) => v.y + v.n)));
}

export function optimizeLadderDutchBook(rawLegs: LadderLeg[]): DutchBookPlan {
  const active = rawLegs.filter((x) => activeOk(x.market));
  const above = active.filter((x) => x.comparator === "above").sort((a, b) => a.strike - b.strike);
  const below = active.filter((x) => x.comparator === "below").sort((a, b) => a.strike - b.strike);
  let cross: DutchBookPlan | null = null;
  for (const a of above) for (const b of below) {
    const p = a.strike < b.strike ? solvePairDutchBook(a.market, "usdcToYes", b.market, "usdcToYes") : solvePairDutchBook(a.market, "usdcToNo", b.market, "usdcToNo");
    if (p && (!cross || p.netProfitUsdc > cross.netProfitUsdc)) cross = { ...p, kind: "CROSS_COMPLEMENT" };
  }
  const isAbove = above.length >= below.length, list = isAbove ? above : below, m = list.length;
  const dens = m >= 2 ? (isAbove ? [1 - list[0]!.market.priceYes, ...list.slice(0, -1).map((x, i) => x.market.priceYes - list[i + 1]!.market.priceYes), list[m - 1]!.market.priceYes]
    : [list[0]!.market.priceYes, ...list.slice(0, -1).map((x, i) => list[i + 1]!.market.priceYes - x.market.priceYes), 1 - list[m - 1]!.market.priceYes]) : [];
  if (m < 2) return cross ?? emptyPlan("Need >= 2 active same-direction legs.", dens);
  const u0 = list.map((x) => (x.market.y - x.market.x) / x.market.lEff), L = list.map((x) => x.market.lEff), pairs: Array<[number, number, number]> = [];
  for (let a = 0; a < m; a++) for (let b = a + 1; b < m; b++) {
    const loI = isAbove ? a : b, hiI = isAbove ? b : a;
    if (list[hiI]!.market.priceYes - list[loI]!.market.priceYes > TAU) pairs.push([loI, hiI, 0]);
    if (Math.abs(list[a]!.strike - list[b]!.strike) < 1e-9 && list[loI]!.market.priceYes - list[hiI]!.market.priceYes > TAU) pairs.push([hiI, loI, 0]);
  }
  if (!pairs.length) return cross ?? emptyPlan(`Coherent ladder: max inversion <= ${(TAU * 100).toFixed(1)}% fee threshold.`, dens);
  const yQ = new Array<number>(m).fill(0), nQ = new Array<number>(m).fill(0);
  for (let it = 0; it < 40; it++) for (let k = 0; k < pairs.length; k++) {
    const [loI, hiI, qOld] = pairs[k]!, yB = yQ[loI]! - qOld, nB = nQ[hiI]! - qOld;
    const cap = Math.min(shareCap(L[loI]!, u0[loI]!, true) - yB, shareCap(L[hiI]!, u0[hiI]!, false) - nB);
    let a = 0, b = cap > 0 && capitalPhi(u0[hiI]! - nB / L[hiI]!) - capitalPhi(u0[loI]! + yB / L[loI]!) > TAU ? cap : 0;
    if (b > 0) for (let s = 0; s < 36; s++) { const mid = 0.5 * (a + b); if (capitalPhi(u0[hiI]! - (nB + mid) / L[hiI]!) - capitalPhi(u0[loI]! + (yB + mid) / L[loI]!) > TAU) a = mid; else b = mid; }
    pairs[k]![2] = a; yQ[loI] = yB + a; nQ[hiI] = nB + a;
  }
  const legs = [];
  for (let i = 0; i < m; i++) {
    if (yQ[i]! > 1e-3 && nQ[i]! > 1e-3) { const c = Math.min(yQ[i]!, nQ[i]!); yQ[i]! -= c; nQ[i]! -= c; }
    if (yQ[i]! > 1e-3) legs.push({ m: list[i]!.market, dir: "usdcToYes" as SwapDirection, qShares: yQ[i]!, idx: i });
    if (nQ[i]! > 1e-3) legs.push({ m: list[i]!.market, dir: "usdcToNo" as SwapDirection, qShares: nQ[i]!, idx: i });
  }
  const uniq = Array.from(new Set(list.map((x) => x.strike)));
  const testPts = [uniq[0]! - 1, ...uniq.slice(0, -1).map((k, i) => 0.5 * (k + uniq[i + 1]!)), uniq[uniq.length - 1]! + 1];
  const multi = verifyOrders(legs, (mp) => Math.min(...testPts.map((sVal) => {
    let v = 0;
    for (let i = 0; i < m; i++) { const slot = mp.get(i); if (slot) v += (isAbove ? sVal > list[i]!.strike : sVal < list[i]!.strike) ? slot.y : slot.n; }
    return v;
  })));
  if (!multi) return cross ?? emptyPlan("Violation < integer/depth threshold.", dens);
  return cross && cross.netProfitUsdc > multi.netProfitUsdc ? cross : { ...multi, kind: legs.length > 2 ? "LADDER_MULTI" : "MONOTONE_PAIR", bucketDensities: dens, notes: `Optimized ${legs.length}-leg ladder bundle across ${m} pools (${TAU * 100}% fee exact).` };
}

export function optimizePartitionDutchBook(markets: AccruedMarketState[]): DutchBookPlan {
  const active = markets.filter(activeOk), N = active.length;
  if (N < 2) return emptyPlan("Need >= 2 active partition legs.");
  const sum = active.reduce((s, m) => s + m.priceYes, 0);
  const under = sum < 1 - TAU - 1e-6, over = sum > 1 + (N - 1) * TAU + 1e-6;
  if (!under && !over) return emptyPlan(`No-arb: Sum=${sum.toFixed(4)} in [${(1 - TAU).toFixed(3)}, ${(1 + (N - 1) * TAU).toFixed(3)}].`);
  const isYes = under, u0 = active.map((m) => (m.y - m.x) / m.lEff), target = isYes ? 1 - TAU : 1 + (N - 1) * TAU;
  let lo = 0, hi = Math.min(...active.map((m, i) => shareCap(m.lEff, u0[i]!, isYes)));
  for (let i = 0; i < 48; i++) {
    const mid = 0.5 * (lo + hi), sY = active.reduce((s, m, j) => s + capitalPhi(u0[j]! + (isYes ? mid : -mid) / m.lEff), 0);
    if (isYes ? sY < target : sY > target) lo = mid; else hi = mid;
  }
  const res = verifyOrders(active.map((m, idx) => ({ m, dir: isYes ? "usdcToYes" : "usdcToNo", qShares: lo, idx })), (mp) => (isYes ? 1 : N - 1) * Math.min(...[...mp.values()].map((v) => v.y + v.n)));
  if (!res) return emptyPlan("Partition spread too thin after 6-dec rounding.");
  return { ...res, kind: isYes ? "PARTITION_UNDER" : "PARTITION_OVER", notes: `${isYes ? "Underround YES" : `Overround NO (threshold 1+(${N}-1)*2%=${(1 + (N - 1) * TAU).toFixed(2)})`} verified across ${N} pools.` };
}
