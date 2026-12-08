/**
 * Live Perpetual Futures telemetry fetcher (Binance FAPI + CoinGecko fallback).
 * Works cleanly in both browser (CORS *) and Node 22+ fetch without API keys.
 */

import {
  annualizeFundingRate,
  computeRealizedVolFromCloses,
  type CryptoAsset,
  type PerpMarketTelemetry,
} from "../core/perpFairValue.ts";

const ASSET_SYMBOLS: Record<CryptoAsset, { binance: string; gecko: string }> = {
  SOL: { binance: "SOLUSDT", gecko: "solana" },
  BTC: { binance: "BTCUSDT", gecko: "bitcoin" },
  ETH: { binance: "ETHUSDT", gecko: "ethereum" },
};

const FALLBACK_TELEMETRY: Record<CryptoAsset, PerpMarketTelemetry> = {
  SOL: {
    asset: "SOL",
    symbol: "SOL-PERP",
    markPrice: 59.38,
    indexPrice: 59.42,
    basisBps: -6.7,
    lastFundingRate8h: 0.00002182,
    fundingAprPct: 2.39,
    realizedVol7d: 0.72,
    openInterestBase: 9_545_168,
    openInterestUsd: 566_792_075,
    updatedAtIso: "2026-12-08T02:00:00.000Z",
    source: "snapshot-fallback",
  },
  BTC: {
    asset: "BTC",
    symbol: "BTC-PERP",
    markPrice: 47_159.79,
    indexPrice: 47_187.01,
    basisBps: -5.8,
    lastFundingRate8h: -0.00000475,
    fundingAprPct: -0.52,
    realizedVol7d: 0.51,
    openInterestBase: 82_000,
    openInterestUsd: 3_867_102_780,
    updatedAtIso: "2026-12-08T02:00:00.000Z",
    source: "snapshot-fallback",
  },
  ETH: {
    asset: "ETH",
    symbol: "ETH-PERP",
    markPrice: 1437.42,
    indexPrice: 1438.13,
    basisBps: -4.9,
    lastFundingRate8h: 0.00006491,
    fundingAprPct: 7.11,
    realizedVol7d: 0.62,
    openInterestBase: 1_240_000,
    openInterestUsd: 1_782_400_800,
    updatedAtIso: "2026-12-08T02:00:00.000Z",
    source: "snapshot-fallback",
  },
};

async function fetchJsonWithTimeout(url: string, timeoutMs = 6000): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAssetTelemetry(asset: CryptoAsset): Promise<PerpMarketTelemetry> {
  const sym = ASSET_SYMBOLS[asset].binance;
  try {
    const [premRaw, oiRaw, klinesRaw] = await Promise.all([
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}`),
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${sym}`),
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=1h&limit=168`),
    ]);

    const prem = premRaw as Record<string, string | number>;
    const oi = oiRaw as Record<string, string | number>;
    const klines = Array.isArray(klinesRaw) ? (klinesRaw as unknown[][]) : [];
    const closes = klines.map((row) => Number(row[4])).filter((n) => Number.isFinite(n) && n > 0);
    const markPrice = Number(prem.markPrice);
    const indexPrice = Number(prem.indexPrice);
    const lastFundingRate8h = Number(prem.lastFundingRate);
    const openInterestBase = Number(oi.openInterest);
    if (!Number.isFinite(markPrice) || markPrice <= 0) throw new Error("Invalid markPrice");

    const basisBps = indexPrice > 0 ? ((markPrice - indexPrice) / indexPrice) * 10_000 : 0;
    const fundingAprPct = annualizeFundingRate(lastFundingRate8h) * 100;
    const realizedVol7d = computeRealizedVolFromCloses(closes);

    return {
      asset,
      symbol: `${asset}-PERP`,
      markPrice,
      indexPrice: indexPrice > 0 ? indexPrice : markPrice,
      basisBps,
      lastFundingRate8h: Number.isFinite(lastFundingRate8h) ? lastFundingRate8h : 0,
      fundingAprPct: Number.isFinite(fundingAprPct) ? fundingAprPct : 0,
      realizedVol7d,
      openInterestBase: Number.isFinite(openInterestBase) ? openInterestBase : 0,
      openInterestUsd: Number.isFinite(openInterestBase) ? openInterestBase * markPrice : 0,
      updatedAtIso: new Date().toISOString(),
      source: "binance-fapi-live",
    };
  } catch {
    return { ...FALLBACK_TELEMETRY[asset], updatedAtIso: new Date().toISOString() };
  }
}

/** Fetch live SOL, BTC, and ETH perpetual telemetry with CoinGecko fallback if primary endpoints are blocked. */
export async function fetchAllPerpTelemetry(): Promise<Record<CryptoAsset, PerpMarketTelemetry>> {
  const [sol, btc, eth] = await Promise.all([
    fetchAssetTelemetry("SOL"),
    fetchAssetTelemetry("BTC"),
    fetchAssetTelemetry("ETH"),
  ]);

  if (sol.source === "snapshot-fallback") {
    try {
      const cg = (await fetchJsonWithTimeout(
        "https://api.coingecko.com/api/v3/simple/price?ids=solana,bitcoin,ethereum&vs_currencies=usd",
      )) as Record<string, { usd?: number }>;
      if (cg.solana?.usd) {
        sol.markPrice = cg.solana.usd;
        sol.indexPrice = cg.solana.usd;
        sol.source = "coingecko-spot-fallback";
      }
      if (cg.bitcoin?.usd) {
        btc.markPrice = cg.bitcoin.usd;
        btc.indexPrice = cg.bitcoin.usd;
        btc.source = "coingecko-spot-fallback";
      }
      if (cg.ethereum?.usd) {
        eth.markPrice = cg.ethereum.usd;
        eth.indexPrice = cg.ethereum.usd;
        eth.source = "coingecko-spot-fallback";
      }
    } catch {
      // Keep clean offline snapshot defaults.
    }
  }

  return { SOL: sol, BTC: btc, ETH: eth };
}

export function getStaticFallbackTelemetry(): Record<CryptoAsset, PerpMarketTelemetry> {
  return {
    SOL: { ...FALLBACK_TELEMETRY.SOL },
    BTC: { ...FALLBACK_TELEMETRY.BTC },
    ETH: { ...FALLBACK_TELEMETRY.ETH },
  };
}
