/**
 * SolScope Browser Terminal: connects live Perp feeds (SOL/BTC/ETH), Solana Devnet/Mainnet
 * pm-AMM pools (GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y), one-tap burner execution,
 * and interactive Uniform LVR comparison curves.
 */

import "./polyfills.ts";
import { PmAmmClient, solscanTxUrl, type MarketAccount } from "@pm-amm/sdk";
import { Connection, PublicKey } from "@solana/web3.js";
import { compareAmmLvrCurves, quoteSwapExact, type AccruedMarketState, type SwapDirection } from "../core/pmAmmEngine.ts";
import {
  analyzeMarketWithPerp,
  parseCryptoStrikeQuestion,
  type CryptoAsset,
  type PerpMarketTelemetry,
  type UnifiedSignal,
} from "../core/perpFairValue.ts";
import { blackScholesDigitalCall } from "../core/normalMath.ts";
import { fetchAllPerpTelemetry, getStaticFallbackTelemetry } from "../feeds/perpFeed.ts";
import {
  SOLANA_CLUSTERS,
  createBurnerPmAmmClient,
  fundDevnetBurner,
  getDevnetBalances,
  loadOrCreateDevnetBurner,
  type WalletBalances,
} from "../solana/burner.ts";
import { fetchMarketsBatched, sdkMarketToAccruedState } from "../solana/pmAmmHelpers.ts";

interface SeededMarketEntry {
  marketId: number;
  pda: string;
  name: string;
  cluster: "devnet" | "mainnet";
  txSig?: string;
}

interface TxLogEntry {
  time: string;
  label: string;
  sig?: string;
  cluster: "devnet" | "mainnet";
  error?: string;
}

const state = {
  cluster: "devnet" as "devnet" | "mainnet",
  telemetries: getStaticFallbackTelemetry() as Record<CryptoAsset, PerpMarketTelemetry>,
  signals: [] as UnifiedSignal[],
  selectedAddress: "" as string,
  tradeDir: "usdcToYes" as SwapDirection,
  tradeUsdc: 10,
  lvrPoolUsdc: 1000,
  lvrHoursLeft: 48,
  devnetConn: new Connection(SOLANA_CLUSTERS.devnet.rpc, "confirmed"),
  mainnetConn: new Connection(SOLANA_CLUSTERS.mainnet.rpc, "confirmed"),
  burnerKp: loadOrCreateDevnetBurner(),
  burnerClient: null as PmAmmClient | null,
  balances: { sol: 0, usdc: 0 } as WalletBalances,
  txLogs: [] as TxLogEntry[],
  customPdas: [] as string[],
};

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function addTxLog(entry: Omit<TxLogEntry, "time">): void {
  state.txLogs.unshift({ ...entry, time: new Date().toLocaleTimeString() });
  if (state.txLogs.length > 25) state.txLogs.pop();
  renderTxLog();
}

function renderPerpStrip(): void {
  const el = document.getElementById("perp-strip");
  if (!el) return;
  const assets: CryptoAsset[] = ["SOL", "BTC", "ETH"];
  el.innerHTML = assets
    .map((a) => {
      const t = state.telemetries[a];
      const aprCls = t.fundingAprPct >= 0 ? "pos" : "neg";
      const priceFmt = t.markPrice >= 1000 ? `$${t.markPrice.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : `$${t.markPrice.toFixed(2)}`;
      const oiFmt = `$${(t.openInterestUsd / 1e6).toFixed(1)}M`;
      return `
        <article class="perp-card">
          <div class="perp-card-top">
            <span class="perp-sym">${esc(t.symbol)}</span>
            <span class="perp-price">${esc(priceFmt)}</span>
          </div>
          <div class="perp-meta">
            <div>Funding APR<strong class="${aprCls}">${t.fundingAprPct >= 0 ? "+" : ""}${t.fundingAprPct.toFixed(2)}%</strong></div>
            <div>7d Realized Vol<strong>${(t.realizedVol7d * 100).toFixed(1)}%</strong></div>
            <div>Open Interest<strong>${esc(oiFmt)}</strong></div>
          </div>
        </article>`;
    })
    .join("");
}

function renderWalletStatus(): void {
  const el = document.getElementById("wallet-status");
  if (!el) return;
  const addr = state.burnerKp.publicKey.toBase58();
  const short = `${addr.slice(0, 4)}…${addr.slice(-4)}`;
  el.innerHTML = `Burner <code>${esc(short)}</code> · <strong>${state.balances.usdc.toFixed(1)} mUSDC</strong> · ${state.balances.sol.toFixed(3)} SOL`;
}

function renderMarketsTable(): void {
  const wrap = document.getElementById("market-table-wrap");
  if (!wrap) return;
  if (state.signals.length === 0) {
    wrap.innerHTML = `<div class="loading-card">Fetching live ${esc(state.cluster)} pm-AMM markets…</div>`;
    return;
  }
  const rows = state.signals
    .map((sig) => {
      const m = sig.market;
      const selected = m.address === state.selectedAddress ? "selected" : "";
      const edgeBps = sig.arbPlan.rawEdgeBps;
      const edgeCls = Math.abs(edgeBps) >= 220 ? (edgeBps > 0 ? "pos" : "neg") : "muted";
      const hrsLeft = (m.secondsLeft / 3600).toFixed(1);
      const ivStr = sig.impliedVol !== null ? `${(sig.impliedVol * 100).toFixed(0)}%` : "—";
      const fairStr = sig.strikeSpec ? `${(sig.fairProbYes * 100).toFixed(1)}%` : "Custom";
      const fmtAmt = (v: number) => (v < 1 ? v.toFixed(2) : v.toFixed(0));
      const actionBadge =
        sig.arbPlan.action === "BUY_YES"
          ? `<span class="pos">BUY YES $${fmtAmt(sig.arbPlan.optimalUsdcIn)}</span>`
          : sig.arbPlan.action === "BUY_NO"
            ? `<span class="neg">BUY NO $${fmtAmt(sig.arbPlan.optimalUsdcIn)}</span>`
            : `<span class="muted">FAIR</span>`;

      return `
        <tr class="mkt-row ${selected}" data-addr="${esc(m.address)}">
          <td class="mkt-name" title="${esc(m.name)}">${esc(m.name || `Market #${m.marketId}`)}</td>
          <td class="mono">${(m.priceYes * 100).toFixed(1)}%</td>
          <td class="mono">${esc(fairStr)}</td>
          <td class="mono ${edgeCls}">${sig.strikeSpec ? `${edgeBps >= 0 ? "+" : ""}${edgeBps} bps` : "—"}</td>
          <td class="mono">${esc(ivStr)}</td>
          <td class="mono">$${m.poolValueUsdc.toFixed(1)}</td>
          <td class="mono">${m.resolved ? "Resolved" : m.expired ? "Expired" : `${hrsLeft}h`}</td>
          <td class="mono">${actionBadge}</td>
        </tr>`;
    })
    .join("");

  wrap.innerHTML = `
    <table>
      <thead>
        <tr>
          <th>Market</th>
          <th>pm-AMM</th>
          <th>Perp Φ</th>
          <th>Edge</th>
          <th>IV</th>
          <th>Cap</th>
          <th>TTL</th>
          <th>Action</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>`;

  wrap.querySelectorAll("tr.mkt-row").forEach((tr) => {
    tr.addEventListener("click", () => {
      const addr = (tr as HTMLElement).dataset.addr;
      if (addr) {
        state.selectedAddress = addr;
        renderMarketsTable();
        renderTicket();
      }
    });
  });
}

function renderTicket(): void {
  const body = document.getElementById("ticket-body");
  const badge = document.getElementById("ticket-badge");
  if (!body || !badge) return;
  const sig = state.signals.find((s) => s.market.address === state.selectedAddress) ?? state.signals[0];
  if (!sig) {
    badge.textContent = "No market";
    body.innerHTML = `<div class="muted">Select or launch a market to inspect quotes and Perp delta hedges.</div>`;
    return;
  }
  const m = sig.market;
  badge.textContent = `#${m.marketId} · ${state.cluster.toUpperCase()}`;

  let quoteHtml = `<div class="muted">Market expired or resolved — swap disabled.</div>`;
  let liveQuoteOut = 0;
  let liveQuoteFee = 0;
  let liveMinOut = 0;
  if (!m.resolved && !m.expired && m.lEff > 0) {
    try {
      const q = quoteSwapExact(m, state.tradeDir, Math.round(state.tradeUsdc * 1e6));
      liveQuoteOut = q.outRaw / 1e6;
      liveQuoteFee = q.feeRaw / 1e6;
      liveMinOut = q.minOutputRaw;
      quoteHtml = `
        <div class="preview-strip">
          Est. Out: <strong>${liveQuoteOut.toFixed(3)} tokens</strong> · 2% Fee: $${liveQuoteFee.toFixed(3)} ·
          Post-Trade YES: <strong>${(q.priceAfter * 100).toFixed(2)}%</strong> · MinOut (1% slip): ${liveMinOut} raw
        </div>`;
    } catch {
      quoteHtml = `<div class="muted">Quote unavailable for current size.</div>`;
    }
  }

  const hedgeAsset = sig.strikeSpec?.asset ?? "SOL";
  const hedgeDir = sig.arbPlan.perpHedgeUnits < 0 ? "SHORT" : "LONG";
  const disabledAttr = state.cluster === "mainnet" || m.resolved || m.expired ? "disabled" : "";
  const tradeDisabledHint =
    state.cluster === "mainnet" ? `<div class="muted">Switch to Devnet above for 1-tap zero-cost execution.</div>` : "";

  body.innerHTML = `
    <div><strong>${esc(m.name || `Market #${m.marketId}`)}</strong><br/><span class="muted mono">${esc(m.address)}</span></div>
    <div class="stat-grid">
      <div class="stat-box"><span>Accrued pm-AMM Price</span><strong>${(m.priceYes * 100).toFixed(2)}% YES</strong></div>
      <div class="stat-box"><span>Perp Fair Φ(d₂)</span><strong>${sig.strikeSpec ? `${(sig.fairProbYes * 100).toFixed(2)}%` : "Non-strike"}</strong></div>
      <div class="stat-box"><span>Optimal Swap EV</span><strong class="${sig.arbPlan.netExpectedProfitUsdc > 0 ? "pos" : ""}">$${sig.arbPlan.netExpectedProfitUsdc.toFixed(2)} (${sig.arbPlan.roiPct.toFixed(1)}% ROI)</strong></div>
      <div class="stat-box"><span>Perp Delta Hedge</span><strong>${Math.abs(sig.arbPlan.perpHedgeUnits) > 1e-4 ? `${hedgeDir} ${Math.abs(sig.arbPlan.perpHedgeUnits).toFixed(4)} ${hedgeAsset}` : "Flat"}</strong></div>
      <div class="stat-box"><span>Daily Uniform LVR</span><strong>$${m.dailyLvrUsdc.toFixed(2)} (${m.dailyLvrPct.toFixed(2)}%/d)</strong></div>
      <div class="stat-box"><span>Effective Liquidity L_eff</span><strong>${(m.lEff / 1e6).toFixed(1)}</strong></div>
    </div>
    <div class="grid-2">
      <label>Direction
        <select id="sel-trade-dir">
          <option value="usdcToYes" ${state.tradeDir === "usdcToYes" ? "selected" : ""}>mUSDC → YES</option>
          <option value="usdcToNo" ${state.tradeDir === "usdcToNo" ? "selected" : ""}>mUSDC → NO</option>
        </select>
      </label>
      <label>Amount (mUSDC)
        <input id="inp-trade-amt" type="number" min="1" max="500" step="1" value="${state.tradeUsdc}" />
      </label>
    </div>
    ${quoteHtml}
    <div class="grid-2">
      <button id="btn-exec-swap" class="action-btn primary" type="button" ${disabledAttr}>Execute Swap</button>
      <button id="btn-exec-lp" class="action-btn secondary" type="button" ${disabledAttr}>Deposit LP ($${state.tradeUsdc})</button>
    </div>
    ${tradeDisabledHint}
  `;

  document.getElementById("sel-trade-dir")?.addEventListener("change", (ev) => {
    state.tradeDir = (ev.target as HTMLSelectElement).value as SwapDirection;
    renderTicket();
  });
  document.getElementById("inp-trade-amt")?.addEventListener("change", (ev) => {
    const val = Number((ev.target as HTMLInputElement).value);
    if (Number.isFinite(val) && val > 0) {
      state.tradeUsdc = val;
      renderTicket();
    }
  });

  document.getElementById("btn-exec-swap")?.addEventListener("click", () => void executeDevnetSwap(m, liveMinOut));
  document.getElementById("btn-exec-lp")?.addEventListener("click", () => void executeDevnetLp(m));
}

async function executeDevnetSwap(m: AccruedMarketState, minOutRaw: number): Promise<void> {
  if (!state.burnerClient) return;
  try {
    addTxLog({ label: `Submitting ${state.tradeDir} ($${state.tradeUsdc}) on #${m.marketId}…`, cluster: "devnet" });
    const sig = await state.burnerClient.send.swap(
      new PublicKey(m.address),
      state.tradeDir,
      Math.round(state.tradeUsdc * 1e6),
      Math.max(1, Math.floor(minOutRaw * 0.98)),
    );
    addTxLog({ label: `Swap confirmed on #${m.marketId}`, sig, cluster: "devnet" });
    await refreshAll();
  } catch (e) {
    addTxLog({ label: "Swap failed", error: e instanceof Error ? e.message : String(e), cluster: "devnet" });
  }
}

async function executeDevnetLp(m: AccruedMarketState): Promise<void> {
  if (!state.burnerClient) return;
  try {
    addTxLog({ label: `Depositing $${state.tradeUsdc} LP on #${m.marketId}…`, cluster: "devnet" });
    const sig = await state.burnerClient.send.depositLiquidity(new PublicKey(m.address), state.tradeUsdc);
    addTxLog({ label: `LP Deposit confirmed on #${m.marketId}`, sig, cluster: "devnet" });
    await refreshAll();
  } catch (e) {
    addTxLog({ label: "LP Deposit failed", error: e instanceof Error ? e.message : String(e), cluster: "devnet" });
  }
}

function renderLvrCharts(): void {
  const wrap = document.getElementById("lvr-chart-wrap");
  if (!wrap) return;
  const rows = compareAmmLvrCurves(state.lvrPoolUsdc, state.lvrHoursLeft);
  const maxVal = Math.max(...rows.map((r) => Math.max(r.pmAmmValueUsdc, r.cpmmValueUsdc)), 1);
  const maxLvr = Math.min(200, Math.max(...rows.map((r) => r.cpmmDailyLvrPct), 5));

  const W = 320;
  const H = 150;
  const pad = 26;
  const mapX = (p: number) => pad + ((p - 0.1) / 0.8) * (W - 2 * pad);
  const mapY = (v: number, ceiling: number) => H - pad - (Math.min(v, ceiling) / ceiling) * (H - 2 * pad);

  const pathFor = (vals: number[], ceiling: number) =>
    vals.map((v, i) => `${i === 0 ? "M" : "L"}${mapX(rows[i]!.price).toFixed(1)},${mapY(v, ceiling).toFixed(1)}`).join(" ");

  const pmValPath = pathFor(rows.map((r) => r.pmAmmValueUsdc), maxVal);
  const cpValPath = pathFor(rows.map((r) => r.cpmmValueUsdc), maxVal);
  const pmLvrPath = pathFor(rows.map((r) => r.pmAmmDailyLvrPct), maxLvr);
  const cpLvrPath = pathFor(rows.map((r) => r.cpmmDailyLvrPct), maxLvr);

  const midRow = rows[4]!;
  const edgeRow = rows[0]!;

  wrap.innerHTML = `
    <div class="chart-card">
      <h4>Pool Value V(P): pm-AMM Concentrated vs CPMM</h4>
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="150">
        <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#334155" />
        <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${H - pad}" stroke="#334155" />
        <path d="${cpValPath}" fill="none" stroke="#94a3b8" stroke-width="2" stroke-dasharray="4 3" />
        <path d="${pmValPath}" fill="none" stroke="#14f195" stroke-width="2.5" />
        <text x="${pad}" y="16" fill="#14f195" font-size="10">pm-AMM V(P)=Lφ(Φ⁻¹(P))</text>
        <text x="${W - 115}" y="16" fill="#94a3b8" font-size="10">CPMM 2√(kP(1-P))</text>
        <text x="${pad}" y="${H - 8}" fill="#94a3b8" font-size="10">P=10%</text>
        <text x="${W / 2 - 12}" y="${H - 8}" fill="#94a3b8" font-size="10">50%</text>
        <text x="${W - 44}" y="${H - 8}" fill="#94a3b8" font-size="10">90%</text>
      </svg>
    </div>
    <div class="chart-card">
      <h4>Daily LVR Bleed (%/day): Uniform ${midRow.pmAmmDailyLvrPct.toFixed(1)}% vs CPMM ${edgeRow.cpmmDailyLvrPct.toFixed(1)}% at Tails</h4>
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="150">
        <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#334155" />
        <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${H - pad}" stroke="#334155" />
        <path d="${cpLvrPath}" fill="none" stroke="#f43f5e" stroke-width="2.2" />
        <path d="${pmLvrPath}" fill="none" stroke="#14f195" stroke-width="2.5" />
        <text x="${pad}" y="16" fill="#14f195" font-size="10">pm-AMM Uniform (${midRow.pmAmmDailyLvrPct.toFixed(1)}%/d)</text>
        <text x="${W - 125}" y="16" fill="#f43f5e" font-size="10">CPMM Tail Bleed</text>
        <text x="${pad}" y="${H - 8}" fill="#94a3b8" font-size="10">P=10%</text>
        <text x="${W / 2 - 12}" y="${H - 8}" fill="#94a3b8" font-size="10">50%</text>
        <text x="${W - 44}" y="${H - 8}" fill="#94a3b8" font-size="10">90%</text>
      </svg>
    </div>`;
}

function renderLaunchPreview(): void {
  const prev = document.getElementById("launch-preview");
  if (!prev) return;
  const asset = (document.getElementById("launch-asset") as HTMLSelectElement | null)?.value as CryptoAsset ?? "SOL";
  const comp = (document.getElementById("launch-comp") as HTMLSelectElement | null)?.value ?? "above";
  const strike = Number((document.getElementById("launch-strike") as HTMLInputElement | null)?.value ?? "62");
  const hours = Number((document.getElementById("launch-hours") as HTMLInputElement | null)?.value ?? "48");
  const perp = state.telemetries[asset];
  if (!Number.isFinite(strike) || strike <= 0 || !Number.isFinite(hours) || hours <= 0) {
    prev.textContent = "Enter positive strike and horizon.";
    return;
  }
  const m = blackScholesDigitalCall(
    perp.markPrice,
    strike,
    hours / (365 * 24),
    perp.realizedVol7d,
    (perp.fundingAprPct || 0) / 100,
  );
  const prob = comp === "above" ? m.probability : 1 - m.probability;
  const bps = Math.min(9900, Math.max(100, Math.round(prob * 10_000)));
  prev.textContent = `${asset} Mark $${perp.markPrice.toFixed(2)} | RV ${(perp.realizedVol7d * 100).toFixed(1)}% -> Fair Φ(d₂) = ${(prob * 100).toFixed(1)}% (${bps} bps)`;
}

function renderTxLog(): void {
  const el = document.getElementById("tx-log");
  if (!el) return;
  if (state.txLogs.length === 0) {
    el.innerHTML = `<div class="muted">No transactions sent yet in this browser session.</div>`;
    return;
  }
  el.innerHTML = state.txLogs
    .map((item) => {
      const link = item.sig
        ? ` — <a href="${esc(solscanTxUrl(item.sig, item.cluster === "mainnet" ? "mainnet-beta" : "devnet"))}" target="_blank" rel="noreferrer">${esc(item.sig.slice(0, 12))}…</a>`
        : "";
      const err = item.error ? ` <span class="neg">[${esc(item.error)}]</span>` : "";
      return `<div class="tx-item">[${esc(item.time)}] ${esc(item.label)}${link}${err}</div>`;
    })
    .join("");
}

async function loadMarkets(): Promise<void> {
  const cfg = SOLANA_CLUSTERS[state.cluster];
  const conn = state.cluster === "devnet" ? state.devnetConn : state.mainnetConn;
  const client = PmAmmClient.readOnly(conn, cfg.programId, cfg.usdcMint);
  const nowSecs = Math.floor(Date.now() / 1000);
  let loaded: Array<{ pubkey: string; account: MarketAccount }> = [];

  try {
    const res = await fetch("./seeded-markets.json").catch(() => null);
    const seeded = res && res.ok ? ((await res.json()) as SeededMarketEntry[]) : [];
    if (state.cluster === "devnet") {
      if (state.txLogs.length === 0) {
        for (const s of seeded) {
          if (s.txSig) addTxLog({ label: `Seeded Market #${s.marketId}: ${s.name}`, sig: s.txSig, cluster: "devnet" });
        }
      }
      const pdaList = [
        ...seeded.filter((s) => s.cluster === "devnet").map((s) => new PublicKey(s.pda)),
        ...state.customPdas.map((s) => new PublicKey(s)),
      ];
      loaded = await fetchMarketsBatched(client, pdaList);
    } else {
      const mainPdas = [
        ...seeded.filter((s) => s.cluster === "mainnet").map((s) => new PublicKey(s.pda)),
        ...state.customPdas.map((s) => new PublicKey(s)),
      ];
      loaded = await fetchMarketsBatched(client, mainPdas, 10);
    }
  } catch (e) {
    addTxLog({ label: "Market RPC fetch warning", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
  }

  const accruedList: AccruedMarketState[] = loaded.map((entry) =>
    sdkMarketToAccruedState(entry.pubkey, entry.account, nowSecs),
  );
  accruedList.sort((a, b) => {
    const aStrike = parseCryptoStrikeQuestion(a.name) ? 1 : 0;
    const bStrike = parseCryptoStrikeQuestion(b.name) ? 1 : 0;
    if (aStrike !== bStrike) return bStrike - aStrike;
    return a.endTs - b.endTs;
  });
  state.signals = accruedList.map((m) => analyzeMarketWithPerp(m, state.telemetries));
  if (!state.selectedAddress && state.signals[0]) {
    state.selectedAddress = state.signals[0].market.address;
  }
  renderMarketsTable();
  renderTicket();
}

async function refreshAll(): Promise<void> {
  state.telemetries = await fetchAllPerpTelemetry();
  renderPerpStrip();
  renderLaunchPreview();
  state.balances = await getDevnetBalances(state.devnetConn, state.burnerKp.publicKey).catch(() => state.balances);
  renderWalletStatus();
  await loadMarkets();
}

async function init(): Promise<void> {
  state.burnerClient = createBurnerPmAmmClient(state.devnetConn, state.burnerKp);
  renderPerpStrip();
  renderWalletStatus();
  renderLvrCharts();
  renderLaunchPreview();
  renderTxLog();

  document.getElementById("btn-cluster-devnet")?.addEventListener("click", () => {
    state.cluster = "devnet";
    state.selectedAddress = "";
    state.signals = [];
    renderMarketsTable();
    document.getElementById("btn-cluster-devnet")?.classList.add("active");
    document.getElementById("btn-cluster-mainnet")?.classList.remove("active");
    void loadMarkets();
  });
  document.getElementById("btn-cluster-mainnet")?.addEventListener("click", () => {
    state.cluster = "mainnet";
    state.selectedAddress = "";
    state.signals = [];
    renderMarketsTable();
    document.getElementById("btn-cluster-mainnet")?.classList.add("active");
    document.getElementById("btn-cluster-devnet")?.classList.remove("active");
    void loadMarkets();
  });

  document.getElementById("btn-faucet")?.addEventListener("click", async () => {
    addTxLog({ label: "Requesting devnet mUSDC + SOL from pm-AMM faucet…", cluster: "devnet" });
    const res = await fundDevnetBurner(state.devnetConn, state.burnerKp.publicKey);
    if (res.funded) {
      const note = res.sol > 0 ? `${res.usdc} mUSDC + ${res.sol} SOL` : `${res.usdc} mUSDC (add Devnet SOL via faucet.solana.com for tx fees)`;
      addTxLog({ label: `Faucet funded ${note}`, sig: res.signature, cluster: "devnet" });
      state.balances = await getDevnetBalances(state.devnetConn, state.burnerKp.publicKey);
      renderWalletStatus();
    } else {
      addTxLog({ label: "Faucet response", error: res.reason, cluster: "devnet" });
    }
  });

  document.getElementById("btn-phantom")?.addEventListener("click", async () => {
    const ph = (globalThis as unknown as { solana?: { isPhantom?: boolean; connect?: () => Promise<{ publicKey: PublicKey }> } }).solana;
    if (!ph?.connect) {
      addTxLog({ label: "Phantom not detected — using zero-popup devnet burner wallet", cluster: "devnet" });
      return;
    }
    try {
      const resp = await ph.connect();
      addTxLog({ label: `Phantom connected: ${resp.publicKey.toBase58().slice(0, 8)}…`, cluster: state.cluster });
    } catch (e) {
      addTxLog({ label: "Phantom connect cancelled", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
    }
  });

  document.getElementById("btn-refresh")?.addEventListener("click", () => void refreshAll());
  document.getElementById("btn-load-pda")?.addEventListener("click", () => {
    const val = (document.getElementById("input-pda") as HTMLInputElement | null)?.value.trim();
    if (!val) return;
    try {
      const pk = new PublicKey(val).toBase58();
      if (!state.customPdas.includes(pk)) state.customPdas.unshift(pk);
      state.selectedAddress = pk;
      void loadMarkets();
    } catch {
      addTxLog({ label: "Invalid Solana PublicKey", error: val, cluster: state.cluster });
    }
  });

  for (const id of ["launch-asset", "launch-comp", "launch-strike", "launch-hours"]) {
    document.getElementById(id)?.addEventListener("input", renderLaunchPreview);
  }
  document.getElementById("rng-lvr-pool")?.addEventListener("input", (ev) => {
    state.lvrPoolUsdc = Number((ev.target as HTMLInputElement).value);
    const lbl = document.getElementById("lbl-lvr-pool");
    if (lbl) lbl.textContent = String(state.lvrPoolUsdc);
    renderLvrCharts();
  });
  document.getElementById("rng-lvr-hours")?.addEventListener("input", (ev) => {
    state.lvrHoursLeft = Number((ev.target as HTMLInputElement).value);
    const lbl = document.getElementById("lbl-lvr-hours");
    if (lbl) lbl.textContent = String(state.lvrHoursLeft);
    renderLvrCharts();
  });

  document.getElementById("launch-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (!state.burnerClient) return;
    const asset = (document.getElementById("launch-asset") as HTMLSelectElement).value as CryptoAsset;
    const comp = (document.getElementById("launch-comp") as HTMLSelectElement).value;
    const strike = Number((document.getElementById("launch-strike") as HTMLInputElement).value);
    const hours = Number((document.getElementById("launch-hours") as HTMLInputElement).value);
    const depositUsdc = Number((document.getElementById("launch-deposit") as HTMLInputElement).value);
    const perp = state.telemetries[asset];
    const m = blackScholesDigitalCall(perp.markPrice, strike, hours / (365 * 24), perp.realizedVol7d, perp.fundingAprPct / 100);
    const prob = comp === "above" ? m.probability : 1 - m.probability;
    const initialPriceBps = Math.min(9900, Math.max(100, Math.round(prob * 10_000)));
    const name = `${asset} ${comp === "above" ? ">" : "<"} $${strike} in ${hours}h`.slice(0, 64);

    try {
      addTxLog({ label: `Creating market "${name}" (${depositUsdc} mUSDC)…`, cluster: "devnet" });
      const res = await state.burnerClient.send.createMarket({
        name,
        durationSecs: Math.max(300, Math.round(hours * 3600)),
        initialPriceBps,
        depositUsdc,
      });
      if (!state.customPdas.includes(res.marketPda)) state.customPdas.unshift(res.marketPda);
      state.selectedAddress = res.marketPda;
      addTxLog({ label: `Created market #${res.marketId}`, sig: res.signature, cluster: "devnet" });
      await refreshAll();
    } catch (e) {
      addTxLog({ label: "Create market failed", error: e instanceof Error ? e.message : String(e), cluster: "devnet" });
    }
  });

  await refreshAll();
}

void init();
