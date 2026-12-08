/**
 * Live Perpetual Futures & Spot/OHLC telemetry fetcher:
 * Pacifica Perps + Phoenix Perps + Jupiter Perps/Price v3 + Kraken Public OHLC (720h),
 * with CoinGecko & static snapshot fallbacks. Browser-CORS safe (US-legal, 0 API keys).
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

const ASSET_SYMBOLS: Record<CryptoAsset, { binance: string; gecko: string; kraken: string; coinbase: string; jupMint: string }> = {
  SOL: {
    binance: "SOLUSDT",
    gecko: "solana",
    kraken: "SOLUSD",
    coinbase: "SOL-USD",
    jupMint: "So11111111111111111111111111111111111111112",
  },
  BTC: {
    binance: "BTCUSDT",
    gecko: "bitcoin",
    kraken: "XBTUSD",
    coinbase: "BTC-USD",
    jupMint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh",
  },
  ETH: {
    binance: "ETHUSDT",
    gecko: "ethereum",
    kraken: "ETHUSD",
    coinbase: "ETH-USD",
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

const OHLC_CACHE_TTL_MS = 300_000;
const OHLC_STORAGE_KEY = "solscope-ohlc-cache-v2";
const PACIFICA_PRICES_TTL_MS = 60_000;
const PACIFICA_COOLDOWN_MS = 90_000;
const ohlcCache = new Map<CryptoAsset, { fetchedAt: number; bars: OhlcBar[] }>();
let pacificaBlockedUntil = 0;
let pacificaPriceCache: { fetchedAt: number; data: Partial<Record<CryptoAsset, PacificaPriceRow>> } | null = null;

function readStoredOhlc(asset: CryptoAsset): { fetchedAt: number; bars: OhlcBar[] } | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(OHLC_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<Record<CryptoAsset, { fetchedAt: number; bars: OhlcBar[] }>>;
    const entry = parsed[asset];
    if (entry && Array.isArray(entry.bars) && entry.bars.length >= 12) return entry;
  } catch {
    // Ignore storage read/parse failures.
  }
  return undefined;
}

function writeStoredOhlc(asset: CryptoAsset, entry: { fetchedAt: number; bars: OhlcBar[] }): void {
  try {
    const raw = globalThis.localStorage?.getItem(OHLC_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    parsed[asset] = { fetchedAt: entry.fetchedAt, bars: entry.bars.slice(-720) };
    globalThis.localStorage?.setItem(OHLC_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Ignore storage quota errors in headless or private mode.
  }
}

async function fetchKrakenOhlcCached(asset: CryptoAsset): Promise<OhlcBar[]> {
  const mem = ohlcCache.get(asset) ?? readStoredOhlc(asset);
  const nowMs = Date.now();
  if (mem && nowMs - mem.fetchedAt < OHLC_CACHE_TTL_MS) {
    ohlcCache.set(asset, mem);
    return mem.bars;
  }
  try {
    const raw = (await fetchJsonWithTimeout(
      `https://api.kraken.com/0/public/OHLC?pair=${ASSET_SYMBOLS[asset].kraken}&interval=60`,
      5000,
    )) as { error?: unknown[]; result?: Record<string, unknown> };
    const result = raw.result ?? {};
    const pairKey = Object.keys(result).find((k) => k !== "last");
    const rows = pairKey && Array.isArray(result[pairKey]) ? (result[pairKey] as unknown[][]) : [];
    const parsed = rows
      .map((r) => ({ o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]) }))
      .filter((b) => Number.isFinite(b.o) && b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0);
    // Kraken returns 721 entries with the current open 1h candle at the end; trim to 720 closed bars.
    const bars = parsed.length > 720 ? parsed.slice(0, -1).slice(-720) : parsed;
    if (bars.length >= 12) {
      const entry = { fetchedAt: nowMs, bars };
      ohlcCache.set(asset, entry);
      writeStoredOhlc(asset, entry);
      return bars;
    }
  } catch {
    // Fall through cleanly to stale cache or CoinGecko fallback.
  }
  if (mem) return mem.bars;
  try {
    const cbRaw = await fetchJsonWithTimeout(
      `https://api.exchange.coinbase.com/products/${ASSET_SYMBOLS[asset].coinbase}/candles?granularity=3600`,
      5000,
    );
    const rows = Array.isArray(cbRaw) ? (cbRaw as unknown[][]) : [];
    // Coinbase candles are [timeSec, low, high, open, close, vol] newest-first; reverse to chronological order.
    const bars = rows
      .map((r) => ({ o: Number(r[3]), h: Number(r[2]), l: Number(r[1]), c: Number(r[4]) }))
      .filter((b) => Number.isFinite(b.o) && b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0)
      .reverse();
    if (bars.length >= 12) {
      const entry = { fetchedAt: nowMs, bars };
      ohlcCache.set(asset, entry);
      writeStoredOhlc(asset, entry);
      return bars;
    }
  } catch {
    // Fall through cleanly to CoinGecko 30d closes.
  }
  try {
    const cg = (await fetchJsonWithTimeout(
      `https://api.coingecko.com/api/v3/coins/${ASSET_SYMBOLS[asset].gecko}/market_chart?vs_currency=usd&days=30`,
      5000,
    )) as { prices?: Array<[number, number]> };
    const pts = (cg.prices ?? []).map((p) => Number(p[1])).filter((p) => Number.isFinite(p) && p > 0);
    const bars = pts.map((c) => ({ o: c, h: c, l: c, c }));
    if (bars.length >= 12) {
      const entry = { fetchedAt: nowMs, bars };
      ohlcCache.set(asset, entry);
      writeStoredOhlc(asset, entry);
      return bars;
    }
  } catch {
    // Keep clean offline volatility defaults if all external OHLC endpoints are unreachable.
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
  const now = Date.now();
  if (pacificaPriceCache && now - pacificaPriceCache.fetchedAt < PACIFICA_PRICES_TTL_MS) {
    return pacificaPriceCache.data;
  }
  if (now < pacificaBlockedUntil) {
    return pacificaPriceCache?.data ?? {};
  }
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
    pacificaPriceCache = { fetchedAt: now, data: out };
    return out;
  } catch {
    pacificaBlockedUntil = now + PACIFICA_COOLDOWN_MS;
    return pacificaPriceCache?.data ?? {};
  }
}

function buildVolStats(asset: CryptoAsset, bars: OhlcBar[]) {
  const closes = bars.map((b) => b.c);
  const bars7d = bars.slice(-168);
  const realizedVol7d = closes.length >= 12 ? computeRealizedVolFromCloses(closes.slice(-168)) : FALLBACK_TELEMETRY[asset].realizedVol7d;
  const realizedVol30d = closes.length >= 200 ? computeRealizedVolFromCloses(closes) : realizedVol7d;
  const volGarmanKlass7d = bars7d.length >= 12 ? (computeGarmanKlassVol(bars7d) ?? undefined) : undefined;
  const volGarmanKlass30d = bars.length >= 200 ? (computeGarmanKlassVol(bars) ?? volGarmanKlass7d) : volGarmanKlass7d;
  return { realizedVol7d, realizedVol30d, volGarmanKlass7d, volGarmanKlass30d };
}

async function fetchBinanceFallbackNodeOnly(asset: CryptoAsset, jupPerps: JupiterPerpsPoolInfo, bars: OhlcBar[]): Promise<PerpMarketTelemetry> {
  // Skip Binance FAPI in browser contexts so US clients never trigger HTTP 451 network errors.
  if (typeof globalThis.window !== "undefined") {
    return { ...FALLBACK_TELEMETRY[asset], ...buildVolStats(asset, bars), jupPerps, updatedAtIso: new Date().toISOString() };
  }
  const sym = ASSET_SYMBOLS[asset].binance;
  try {
    const [premRaw, oiRaw] = await Promise.all([
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}`, 4500),
      fetchJsonWithTimeout(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${sym}`, 4500),
    ]);
    const prem = premRaw as Record<string, string | number>;
    const oi = oiRaw as Record<string, string | number>;
    const markPrice = Number(prem.markPrice);
    const indexPrice = Number(prem.indexPrice);
    const lastFundingRate8h = Number(prem.lastFundingRate);
    const openInterestBase = Number(oi.openInterest);
    if (!Number.isFinite(markPrice) || markPrice <= 0) throw new Error("Invalid markPrice");

    const basisBps = indexPrice > 0 ? ((markPrice - indexPrice) / indexPrice) * 10_000 : 0;
    const fundingAprPct = annualizeFundingRate(lastFundingRate8h) * 100;
    return {
      asset,
      symbol: `${asset}-PERP`,
      markPrice,
      indexPrice: indexPrice > 0 ? indexPrice : markPrice,
      basisBps,
      lastFundingRate8h: Number.isFinite(lastFundingRate8h) ? lastFundingRate8h : 0,
      fundingAprPct: Number.isFinite(fundingAprPct) ? fundingAprPct : 0,
      ...buildVolStats(asset, bars),
      openInterestBase: Number.isFinite(openInterestBase) ? openInterestBase : 0,
      openInterestUsd: Number.isFinite(openInterestBase) ? openInterestBase * markPrice : 0,
      jupPerps,
      updatedAtIso: new Date().toISOString(),
      source: "binance-fapi+jupiter-perps",
    };
  } catch {
    return { ...FALLBACK_TELEMETRY[asset], ...buildVolStats(asset, bars), jupPerps, updatedAtIso: new Date().toISOString() };
  }
}

function assembleAssetTelemetry(
  asset: CryptoAsset,
  pacRow: PacificaPriceRow | undefined,
  phx: PhoenixPerpsInfo | undefined,
  jupSpot: JupiterSpotInfo | undefined,
  jupPerps: JupiterPerpsPoolInfo,
  bars: OhlcBar[],
): PerpMarketTelemetry | null {
  const vols = buildVolStats(asset, bars);
  const nowIso = new Date().toISOString();
  if (pacRow) {
    const markPrice = Number(pacRow.mark);
    const indexPrice = Number(pacRow.oracle);
    const funding1h = Number(pacRow.funding);
    const openInterestBase = Number(pacRow.open_interest);
    if (Number.isFinite(markPrice) && markPrice > 0) {
      const basisBps = indexPrice > 0 ? ((markPrice - indexPrice) / indexPrice) * 10_000 : 0;
      const lastFundingRate8h = Number.isFinite(funding1h) ? funding1h * 8 : 0;
      const fundingAprPct = Number.isFinite(funding1h) ? funding1h * 8760 * 100 : 0;
      return {
        asset,
        symbol: `${asset}-PERP`,
        markPrice,
        indexPrice: indexPrice > 0 ? indexPrice : markPrice,
        basisBps,
        lastFundingRate8h,
        fundingAprPct,
        ...vols,
        openInterestBase: Number.isFinite(openInterestBase) ? openInterestBase : 0,
        openInterestUsd: Number.isFinite(openInterestBase) ? openInterestBase * markPrice : 0,
        jupPerps,
        jupSpot,
        phoenixPerps: phx,
        updatedAtIso: nowIso,
        source: phx ? "pacifica+phoenix+jupiter+kraken" : "pacifica+jupiter-perps",
      };
    }
  }
  // If Pacifica is unavailable or rate-limited, prefer live Phoenix Perps + Jupiter Price v3 + Kraken OHLC over any static snapshot.
  const liveMark = phx?.markPrice ?? jupSpot?.usdPrice;
  if (liveMark && liveMark > 0) {
    const indexPrice = jupSpot?.usdPrice ?? liveMark;
    const fundingAprPct = phx?.fundingAprPct ?? 0;
    const lastFundingRate8h = fundingAprPct / (100 * 3 * 365);
    const openInterestUsd = phx?.openInterestUsd ?? 0;
    return {
      asset,
      symbol: `${asset}-PERP`,
      markPrice: liveMark,
      indexPrice,
      basisBps: indexPrice > 0 ? ((liveMark - indexPrice) / indexPrice) * 10_000 : 0,
      lastFundingRate8h,
      fundingAprPct,
      ...vols,
      openInterestBase: liveMark > 0 ? openInterestUsd / liveMark : 0,
      openInterestUsd,
      jupPerps,
      jupSpot,
      phoenixPerps: phx,
      updatedAtIso: nowIso,
      source: phx ? "phoenix+jupiter+kraken" : "jupiter-price-v3+kraken",
    };
  }
  return null;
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

/**
 * Fetch live SOL, BTC, and ETH telemetry:
 * Primary: Phoenix Perps + Jupiter Perps/Price v3 + Kraken Public OHLC (720h, US-legal browser CORS 200).
 * Fallback: Pacifica Perps (on-demand if Phoenix misses an asset) -> Binance (Node) -> CoinGecko -> snapshot.
 */
export async function fetchAllPerpTelemetry(): Promise<Record<CryptoAsset, PerpMarketTelemetry>> {
  const [jupSpots, phxMap, jupSol, jupBtc, jupEth, barsSol, barsBtc, barsEth] = await Promise.all([
    fetchJupiterSpotAll(),
    fetchPhoenixAll(),
    fetchJupiterPoolInfo("SOL"),
    fetchJupiterPoolInfo("BTC"),
    fetchJupiterPoolInfo("ETH"),
    fetchKrakenOhlcCached("SOL"),
    fetchKrakenOhlcCached("BTC"),
    fetchKrakenOhlcCached("ETH"),
  ]);

  const needPacifica = !phxMap.SOL || !phxMap.BTC || !phxMap.ETH;
  const pacMap = needPacifica ? await fetchPacificaAll() : {};

  const jupMap: Record<CryptoAsset, JupiterPerpsPoolInfo> = { SOL: jupSol, BTC: jupBtc, ETH: jupEth };
  const barsMap: Record<CryptoAsset, OhlcBar[]> = { SOL: barsSol, BTC: barsBtc, ETH: barsEth };

  const sol =
    assembleAssetTelemetry("SOL", pacMap.SOL, phxMap.SOL, jupSpots.SOL, jupMap.SOL, barsMap.SOL) ??
    (await fetchBinanceFallbackNodeOnly("SOL", jupMap.SOL, barsMap.SOL));
  const btc =
    assembleAssetTelemetry("BTC", pacMap.BTC, phxMap.BTC, jupSpots.BTC, jupMap.BTC, barsMap.BTC) ??
    (await fetchBinanceFallbackNodeOnly("BTC", jupMap.BTC, barsMap.BTC));
  const eth =
    assembleAssetTelemetry("ETH", pacMap.ETH, phxMap.ETH, jupSpots.ETH, jupMap.ETH, barsMap.ETH) ??
    (await fetchBinanceFallbackNodeOnly("ETH", jupMap.ETH, barsMap.ETH));

  const map: Record<CryptoAsset, PerpMarketTelemetry> = { SOL: sol, BTC: btc, ETH: eth };
  for (const a of ["SOL", "BTC", "ETH"] as CryptoAsset[]) {
    if (jupSpots[a]) map[a].jupSpot = jupSpots[a];
    if (phxMap[a]) map[a].phoenixPerps = phxMap[a];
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
