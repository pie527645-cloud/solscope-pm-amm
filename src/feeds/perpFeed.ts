/**
 * Live Perpetual Futures telemetry fetcher (Binance FAPI + CoinGecko fallback).
 * Works cleanly in both browser (CORS *) and Node 22+ fetch without API keys.
 */

import {
  annualizeFundingRate,
  computeGarmanKlassVol,
  computeRealizedVolFromCloses,
  parseJupiterPoolInfo,
  type CryptoAsset,
  type JupiterPerpsPoolInfo,
  type JupiterSpotInfo,
  type OhlcBar,
  type PerpMarketTelemetry,
  type PhoenixPerpsInfo,
} from "../core/perpFairValue.ts";

const ASSET_SYMBOLS: Record<CryptoAsset, { binance: string; gecko: string; jupMint: string }> = {
  SOL: {
    binance: "SOLUSDT",
    gecko: "solana",
    jupMint: "So11111111111111111111111111111111111111112",
  },
  BTC: {
    binance: "BTCUSDT",
    gecko: "bitcoin",
    jupMint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
  },
  ETH: {
    binance: "ETHUSDT",
    gecko: "ethereum",
    jupMint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs",
  },
};

const FALLBACK_JUPITER: Record<CryptoAsset, JupiterPerpsPoolInfo> = {
  SOL: {
    mint: ASSET_SYMBOLS.SOL.jupMint,
    longUtilizationPct: 7.4,
    shortUtilizationPct: 50.89,
    longBorrowRateHrPct: 0.0014,
    shortBorrowRateHrPct: 0.0005,
    longAvailableUsd: 10_000_000,
    shortAvailableUsd: 10_000_000,
    openFeePct: 0.06,
    source: "jupiter-snapshot-fallback",
  },
  BTC: {
    mint: ASSET_SYMBOLS.BTC.jupMint,
    longUtilizationPct: 15.69,
    shortUtilizationPct: 50.89,
    longBorrowRateHrPct: 0.0014,
    shortBorrowRateHrPct: 0.0005,
    longAvailableUsd: 20_000_000,
    shortAvailableUsd: 20_000_000,
    openFeePct: 0.06,
    source: "jupiter-snapshot-fallback",
  },
  ETH: {
    mint: ASSET_SYMBOLS.ETH.jupMint,
    longUtilizationPct: 6.82,
    shortUtilizationPct: 50.89,
    longBorrowRateHrPct: 0.0013,
    shortBorrowRateHrPct: 0.0005,
    longAvailableUsd: 20_000_000,
    shortAvailableUsd: 20_000_000,
    openFeePct: 0.06,
    source: "jupiter-snapshot-fallback",
  },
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
    const rawText = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}: ${rawText.slice(0, 80)}`);
    try {
      return JSON.parse(rawText);
    } catch {
      throw new Error(`Non-JSON payload from ${url}: ${rawText.slice(0, 80)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

const KLINE_CACHE_TTL_MS = 300_000;
const KLINE_STORAGE_KEY = "solscope-pacifica-kline-cache-v1";
const pacificaKlineCache = new Map<CryptoAsset, { fetchedAt: number; bars: OhlcBar[] }>();
let pacificaKlineQueue: Promise<void> = Promise.resolve();
let lastPacificaKlineReqAt = 0;

function readStoredKline(asset: CryptoAsset): { fetchedAt: number; bars: OhlcBar[] } | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(KLINE_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<Record<CryptoAsset, { fetchedAt: number; bars: OhlcBar[] }>>;
    const entry = parsed[asset];
    if (entry && Array.isArray(entry.bars) && entry.bars.length >= 12) return entry;
  } catch {
    // Ignore storage read/parse failures.
  }
  return undefined;
}

function writeStoredKline(asset: CryptoAsset, entry: { fetchedAt: number; bars: OhlcBar[] }): void {
  try {
    const raw = globalThis.localStorage?.getItem(KLINE_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    parsed[asset] = { fetchedAt: entry.fetchedAt, bars: entry.bars.slice(-720) };
    globalThis.localStorage?.setItem(KLINE_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage quota errors in headless or private mode.
  }
}

async function schedulePacificaKline<T>(fn: () => Promise<T>): Promise<T> {
  const prev = pacificaKlineQueue;
  let release!: () => void;
  pacificaKlineQueue = new Promise<void>((res) => {
    release = res;
  });
  await prev;
  try {
    const waitMs = Math.max(0, 380 - (Date.now() - lastPacificaKlineReqAt));
    if (waitMs > 0) await new Promise((res) => setTimeout(res, waitMs));
    lastPacificaKlineReqAt = Date.now();
    return await fn();
  } finally {
    release();
  }
}

async function fetchPacificaKlinesCached(asset: CryptoAsset): Promise<OhlcBar[]> {
  const mem = pacificaKlineCache.get(asset) ?? readStoredKline(asset);
  const nowMs = Date.now();
  if (mem && nowMs - mem.fetchedAt < KLINE_CACHE_TTL_MS) {
    pacificaKlineCache.set(asset, mem);
    return mem.bars;
  }
  const startMs = nowMs - 30 * 86_400_000;
  try {
    const klineRaw = (await schedulePacificaKline(() =>
      fetchJsonWithTimeout(
        `https://api.pacifica.fi/api/v1/kline?symbol=${asset}&interval=1h&start_time=${startMs}&end_time=${nowMs}`,
        5000,
      ),
    )) as { data?: Array<{ o?: string | number; h?: string | number; l?: string | number; c?: string | number }> };
    const bars: OhlcBar[] = (klineRaw.data ?? [])
      .map((k) => ({ o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c) }))
      .filter((b) => Number.isFinite(b.o) && b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
    if (bars.length >= 12) {
      const entry = { fetchedAt: nowMs, bars };
      pacificaKlineCache.set(asset, entry);
      writeStoredKline(asset, entry);
      return bars;
    }
  } catch {
    // Plain-text 429 "Rate limit exceeded" or network blip; fall back to stale cache or Binance OHLC.
  }
  if (mem) return mem.bars;
  try {
    const klinesRaw = await fetchJsonWithTimeout(
      `https://fapi.binance.com/fapi/v1/klines?symbol=${ASSET_SYMBOLS[asset].binance}&interval=1h&limit=720`,
      5000,
    );
    const klines = Array.isArray(klinesRaw) ? (klinesRaw as unknown[][]) : [];
    const bars = klines
      .map((row) => ({ o: Number(row[1]), h: Number(row[2]), l: Number(row[3]), c: Number(row[4]) }))
      .filter((b) => b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
    if (bars.length >= 12) {
      const entry = { fetchedAt: nowMs, bars };
      pacificaKlineCache.set(asset, entry);
      writeStoredKline(asset, entry);
      return bars;
    }
  } catch {
    // Binance may return 451 in restricted regions; caller handles fallback volatility cleanly.
  }
  return [];
}

interface PacificaPriceRow {
  symbol: string;
  mark: string;
  oracle: string;
  funding: string;
  open_interest: string;
  volume_24h?: string;
}

async function fetchJupiterPoolInfo(asset: CryptoAsset): Promise<JupiterPerpsPoolInfo> {
  const mint = ASSET_SYMBOLS[asset].jupMint;
  try {
    const [poolRaw, statsRaw] = await Promise.all([
      fetchJsonWithTimeout(`https://perps-api.jup.ag/v1/pool-info?mint=${mint}`, 5000),
      fetchJsonWithTimeout(`https://perps-api.jup.ag/v1/market-stats?mint=${mint}`, 5000).catch(() => null),
    ]);
    const parsed = parseJupiterPoolInfo(mint, poolRaw, "jupiter-perps-live") ?? { ...FALLBACK_JUPITER[asset] };
    if (statsRaw && typeof statsRaw === "object") {
      const vol = Number((statsRaw as Record<string, unknown>).volume);
      if (Number.isFinite(vol) && vol > 0) parsed.volume24hUsd = vol;
    }
    return parsed;
  } catch {
    return { ...FALLBACK_JUPITER[asset] };
  }
}

async function fetchPacificaAll(): Promise<Partial<Record<CryptoAsset, PacificaPriceRow>>> {
  try {
    const raw = (await fetchJsonWithTimeout("https://api.pacifica.fi/api/v1/info/prices", 5000)) as {
      success?: boolean;
      data?: PacificaPriceRow[];
    };
    const out: Partial<Record<CryptoAsset, PacificaPriceRow>> = {};
    for (const row of raw.data ?? []) {
      if (row.symbol === "SOL" || row.symbol === "BTC" || row.symbol === "ETH") {
        out[row.symbol] = row;
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function fetchBinanceFallback(asset: CryptoAsset, jupPerps: JupiterPerpsPoolInfo): Promise<PerpMarketTelemetry> {
  const sym = ASSET_SYMBOLS[asset].binance;
  try {
    const [premRaw, oiRaw, klinesRaw] = await Promise.all([
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}`, 5000),
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${sym}`, 5000),
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=1h&limit=720`, 5000),
    ]);

    const prem = premRaw as Record<string, string | number>;
    const oi = oiRaw as Record<string, string | number>;
    const klines = Array.isArray(klinesRaw) ? (klinesRaw as unknown[][]) : [];
    const bars: OhlcBar[] = klines
      .map((row) => ({ o: Number(row[1]), h: Number(row[2]), l: Number(row[3]), c: Number(row[4]) }))
      .filter((b) => b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
    const closes = bars.map((b) => b.c);
    const markPrice = Number(prem.markPrice);
    const indexPrice = Number(prem.indexPrice);
    const lastFundingRate8h = Number(prem.lastFundingRate);
    const openInterestBase = Number(oi.openInterest);
    if (!Number.isFinite(markPrice) || markPrice <= 0) throw new Error("Invalid markPrice");

    const basisBps = indexPrice > 0 ? ((markPrice - indexPrice) / indexPrice) * 10_000 : 0;
    const fundingAprPct = annualizeFundingRate(lastFundingRate8h) * 100;
    const bars7d = bars.slice(-168);
    const realizedVol7d = computeRealizedVolFromCloses(closes.slice(-168));
    const realizedVol30d = closes.length >= 200 ? computeRealizedVolFromCloses(closes) : realizedVol7d;
    const volGarmanKlass7d = computeGarmanKlassVol(bars7d) ?? undefined;
    const volGarmanKlass30d = bars.length >= 200 ? (computeGarmanKlassVol(bars) ?? volGarmanKlass7d) : volGarmanKlass7d;

    return {
      asset,
      symbol: `${asset}-PERP`,
      markPrice,
      indexPrice: indexPrice > 0 ? indexPrice : markPrice,
      basisBps,
      lastFundingRate8h: Number.isFinite(lastFundingRate8h) ? lastFundingRate8h : 0,
      fundingAprPct: Number.isFinite(fundingAprPct) ? fundingAprPct : 0,
      realizedVol7d,
      realizedVol30d,
      volGarmanKlass7d,
      volGarmanKlass30d,
      openInterestBase: Number.isFinite(openInterestBase) ? openInterestBase : 0,
      openInterestUsd: Number.isFinite(openInterestBase) ? openInterestBase * markPrice : 0,
      jupPerps,
      updatedAtIso: new Date().toISOString(),
      source: "binance-fapi+jupiter-perps",
    };
  } catch {
    return { ...FALLBACK_TELEMETRY[asset], jupPerps, updatedAtIso: new Date().toISOString() };
  }
}

async function fetchAssetTelemetry(
  asset: CryptoAsset,
  pacRow: PacificaPriceRow | undefined,
  jupPerps: JupiterPerpsPoolInfo,
): Promise<PerpMarketTelemetry> {
  if (pacRow) {
    const markPrice = Number(pacRow.mark);
    const indexPrice = Number(pacRow.oracle);
    const funding1h = Number(pacRow.funding);
    const openInterestBase = Number(pacRow.open_interest);
    if (Number.isFinite(markPrice) && markPrice > 0) {
      const bars = await fetchPacificaKlinesCached(asset);
      const closes = bars.map((b) => b.c);
      const basisBps = indexPrice > 0 ? ((markPrice - indexPrice) / indexPrice) * 10_000 : 0;
      // Pacifica settles hourly (8,760 periods/year); convert 1h rate to 8h-equivalent + APR.
      const lastFundingRate8h = Number.isFinite(funding1h) ? funding1h * 8 : 0;
      const fundingAprPct = Number.isFinite(funding1h) ? funding1h * 8760 * 100 : 0;
      const bars7d = bars.slice(-168);
      const realizedVol7d = closes.length >= 12 ? computeRealizedVolFromCloses(closes.slice(-168)) : FALLBACK_TELEMETRY[asset].realizedVol7d;
      const realizedVol30d = closes.length >= 200 ? computeRealizedVolFromCloses(closes) : realizedVol7d;
      const volGarmanKlass7d = bars7d.length >= 12 ? (computeGarmanKlassVol(bars7d) ?? undefined) : undefined;
      const volGarmanKlass30d = bars.length >= 200 ? (computeGarmanKlassVol(bars) ?? volGarmanKlass7d) : volGarmanKlass7d;
      return {
        asset,
        symbol: `${asset}-PERP`,
        markPrice,
        indexPrice: indexPrice > 0 ? indexPrice : markPrice,
        basisBps,
        lastFundingRate8h,
        fundingAprPct,
        realizedVol7d,
        realizedVol30d,
        volGarmanKlass7d,
        volGarmanKlass30d,
        openInterestBase: Number.isFinite(openInterestBase) ? openInterestBase : 0,
        openInterestUsd: Number.isFinite(openInterestBase) ? openInterestBase * markPrice : 0,
        jupPerps,
        updatedAtIso: new Date().toISOString(),
        source: "pacifica+jupiter-perps",
      };
    }
  }
  return fetchBinanceFallback(asset, jupPerps);
}

async function fetchJupiterSpotAll(): Promise<Partial<Record<CryptoAsset, JupiterSpotInfo>>> {
  try {
    const ids = `${ASSET_SYMBOLS.SOL.jupMint},${ASSET_SYMBOLS.BTC.jupMint},${ASSET_SYMBOLS.ETH.jupMint}`;
    const raw = (await fetchJsonWithTimeout(`https://api.jup.ag/price/v3?ids=${ids}`, 5000)) as Record<
      string,
      { usdPrice?: number; liquidity?: number; priceChange24h?: number; blockId?: number }
    >;
    const out: Partial<Record<CryptoAsset, JupiterSpotInfo>> = {};
    for (const asset of ["SOL", "BTC", "ETH"] as CryptoAsset[]) {
      const entry = raw[ASSET_SYMBOLS[asset].jupMint];
      if (entry && typeof entry.usdPrice === "number" && Number.isFinite(entry.usdPrice) && entry.usdPrice > 0) {
        out[asset] = {
          usdPrice: entry.usdPrice,
          solanaLiquidityUsd: Number(entry.liquidity ?? 0) || 0,
          change24hPct: Number(entry.priceChange24h ?? 0) || 0,
          blockId: Number(entry.blockId ?? 0) || 0,
          source: "jupiter-price-v3",
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function fetchPhoenixAll(): Promise<Partial<Record<CryptoAsset, PhoenixPerpsInfo>>> {
  try {
    const raw = (await fetchJsonWithTimeout("https://perp-api.phoenix.trade/v1/markets/stats/latest", 5000)) as {
      markets?: Array<{
        symbol?: string;
        mark_price?: number;
        annualized_funding_rate?: number;
        day_volume_usd?: number;
        open_interest?: number;
      }>;
    };
    const out: Partial<Record<CryptoAsset, PhoenixPerpsInfo>> = {};
    for (const m of raw.markets ?? []) {
      if (m.symbol === "SOL" || m.symbol === "BTC" || m.symbol === "ETH") {
        const mp = Number(m.mark_price);
        if (Number.isFinite(mp) && mp > 0) {
          out[m.symbol] = {
            markPrice: mp,
            fundingAprPct: Number(m.annualized_funding_rate ?? 0) || 0,
            dayVolumeUsd: Number(m.day_volume_usd ?? 0) || 0,
            openInterestUsd: (Number(m.open_interest ?? 0) || 0) * mp,
          };
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** Fetch live SOL, BTC, and ETH Solana-native (Pacifica + Jupiter + Phoenix) telemetry with CEX/CoinGecko fallback. */
export async function fetchAllPerpTelemetry(): Promise<Record<CryptoAsset, PerpMarketTelemetry>> {
  const [pacMap, jupSpots, phxMap, jupSol, jupBtc, jupEth] = await Promise.all([
    fetchPacificaAll(),
    fetchJupiterSpotAll(),
    fetchPhoenixAll(),
    fetchJupiterPoolInfo("SOL"),
    fetchJupiterPoolInfo("BTC"),
    fetchJupiterPoolInfo("ETH"),
  ]);

  const [sol, btc, eth] = await Promise.all([
    fetchAssetTelemetry("SOL", pacMap.SOL, jupSol),
    fetchAssetTelemetry("BTC", pacMap.BTC, jupBtc),
    fetchAssetTelemetry("ETH", pacMap.ETH, jupEth),
  ]);

  const map: Record<CryptoAsset, PerpMarketTelemetry> = { SOL: sol, BTC: btc, ETH: eth };
  for (const a of ["SOL", "BTC", "ETH"] as CryptoAsset[]) {
    const js = jupSpots[a];
    if (js) {
      map[a].jupSpot = js;
      if (map[a].source === "snapshot-fallback") {
        map[a].markPrice = js.usdPrice;
        map[a].indexPrice = js.usdPrice;
        map[a].source = "jupiter-price-v3+perps";
      }
    }
    if (phxMap[a]) {
      map[a].phoenixPerps = phxMap[a];
    }
  }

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

  return map;
}

export function getStaticFallbackTelemetry(): Record<CryptoAsset, PerpMarketTelemetry> {
  return {
    SOL: { ...FALLBACK_TELEMETRY.SOL, jupPerps: { ...FALLBACK_JUPITER.SOL } },
    BTC: { ...FALLBACK_TELEMETRY.BTC, jupPerps: { ...FALLBACK_JUPITER.BTC } },
    ETH: { ...FALLBACK_TELEMETRY.ETH, jupPerps: { ...FALLBACK_JUPITER.ETH } },
  };
}
