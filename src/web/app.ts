/**
 * SolScope Browser Terminal: connects live Perp feeds (SOL/BTC/ETH), Solana Devnet/Mainnet
 * pm-AMM pools (GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y), one-tap burner execution,
 * and interactive Uniform LVR comparison curves.
 */

import "./polyfills.ts";
import { PmAmmClient, solscanTxUrl, type MarketAccount } from "@pm-amm/sdk";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  compareAmmLvrCurves,
  computeLpBreakevenMetrics,
  quoteSwapExact,
  recommendPerpHedgeExecution,
  runLpHedgeStressBacktest,
  type AccruedMarketState,
  type SwapDirection,
} from "../core/pmAmmEngine.ts";
import {
  analyzeMarketWithPerp,
  analyzeStrikeLadderCoherence,
  computeJupiterHedgeCost,
  parseCryptoStrikeQuestion,
  selectHorizonAnnualVol,
  type CryptoAsset,
  type PerpMarketTelemetry,
  type UnifiedSignal,
} from "../core/perpFairValue.ts";
import { studentT8DigitalCall } from "../core/normalMath.ts";
import { fetchAllPerpTelemetry, getStaticFallbackTelemetry } from "../feeds/perpFeed.ts";
import {
  SOLANA_CLUSTERS,
  createBurnerPmAmmClient,
  createWalletPmAmmClient,
  fundDevnetBurner,
  getClusterBalances,
  loadOrCreateDevnetBurner,
  type ExternalSolanaWallet,
  type WalletBalances,
} from "../solana/burner.ts";
import { fetchMarketsBatched, quoteSdkMarketSwap, sdkMarketToAccruedState } from "../solana/pmAmmHelpers.ts";
import { optimizeLadderDutchBook } from "../core/coherenceOptimizer.ts";

interface SeededMarketEntry {
  marketId: number;
  pda: string;
  name: string;
  cluster: "devnet" | "mainnet";
  source?: string;
  txSig?: string;
  swapTx?: string;
  lpTx?: string;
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
  lvrElapsedPct: 50,
  devnetConn: new Connection(SOLANA_CLUSTERS.devnet.rpc, { commitment: "confirmed", disableRetryOnRateLimit: true }),
  mainnetConn: new Connection(SOLANA_CLUSTERS.mainnet.rpc, { commitment: "confirmed", disableRetryOnRateLimit: true }),
  burnerKp: loadOrCreateDevnetBurner(),
  burnerClient: null as PmAmmClient | null,
  connectedWallet: null as { providerName: "Phantom" | "Solflare"; wallet: ExternalSolanaWallet } | null,
  balances: { sol: 0, usdc: 0 } as WalletBalances,
  txLogs: [] as TxLogEntry[],
  customPdas: [] as string[],
  seededProofs: new Map<string, SeededMarketEntry>(),
  cachedSignals: { devnet: [] as UnifiedSignal[], mainnet: [] as UnifiedSignal[] },
  filterPerpOnly: true,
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
      const jp = t.jupPerps;
      const js = t.jupSpot;
      const px = t.phoenixPerps;
      const solLiqdUsd = js?.solanaLiquidityUsd ?? jp?.longAvailableUsd ?? 0;
      const venueTag = px
        ? `Phx ${px.fundingAprPct >= 0 ? "+" : ""}${px.fundingAprPct.toFixed(1)}% ($${(px.dayVolumeUsd / 1e6).toFixed(1)}M)`
        : t.source.startsWith("pacifica")
          ? "Pacifica"
          : "Perp";
      const jupRow = jp
        ? `<div class="jup-strip"><span>Jup L/S: <b>${jp.longUtilizationPct.toFixed(1)}% / ${jp.shortUtilizationPct.toFixed(1)}%</b></span><span>${venueTag}</span><span>Sol Liqd: <b>$${(solLiqdUsd / 1e6).toFixed(0)}M</b></span></div>`
        : "";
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
          ${jupRow}
        </article>`;
    })
    .join("");
}

function activeOwner(): PublicKey {
  return state.connectedWallet?.wallet.publicKey ?? state.burnerKp.publicKey;
}

function activeConnection(): Connection {
  return state.cluster === "devnet" ? state.devnetConn : state.mainnetConn;
}

function activeClient(): PmAmmClient | null {
  if (state.connectedWallet) {
    return createWalletPmAmmClient(activeConnection(), state.connectedWallet.wallet, state.cluster);
  }
  return state.cluster === "devnet" ? state.burnerClient : null;
}

async function refreshWalletBalances(): Promise<void> {
  if (state.cluster === "mainnet" && !state.connectedWallet) {
    state.balances = { sol: 0, usdc: 0 };
    renderWalletStatus();
    return;
  }
  state.balances = await getClusterBalances(activeConnection(), activeOwner(), state.cluster).catch(() => state.balances);
  renderWalletStatus();
}

function renderWalletStatus(): void {
  const el = document.getElementById("wallet-status");
  if (!el) return;
  const addr = activeOwner().toBase58();
  const short = `${addr.slice(0, 4)}…${addr.slice(-4)}`;
  const roleLabel = state.connectedWallet ? state.connectedWallet.providerName : "Burner";
  const unitLabel = state.cluster === "mainnet" ? "USDC" : "mUSDC";
  const solHint =
    state.cluster === "devnet" && state.balances.sol < 0.005
      ? ` <button id="btn-copy-burner" class="btn-mini" type="button" title="${esc(addr)}">Copy Addr</button><a href="https://faucet.solana.com" target="_blank" rel="noreferrer">SOL Faucet ↗</a>`
      : "";
  el.innerHTML = `${esc(roleLabel)} <code>${esc(short)}</code> · <strong>${state.balances.usdc.toFixed(1)} ${unitLabel}</strong> · ${state.balances.sol.toFixed(3)} SOL${solHint}`;
  document.getElementById("btn-copy-burner")?.addEventListener("click", () => {
    void globalThis.navigator?.clipboard?.writeText(addr);
    addTxLog({ label: `Copied wallet address ${addr}`, cluster: state.cluster });
  });
}

function renderCoherenceStrip(visibleCount: number): void {
  const el = document.getElementById("coherence-strip");
  if (!el) return;
  const coh = analyzeStrikeLadderCoherence(state.signals);
  const bucketKeyFor = (s: UnifiedSignal): string => {
    const d = new Date(s.market.endTs * 1000).toISOString().slice(5, 10);
    return `${s.strikeSpec!.asset} ${s.strikeSpec!.comparator === "above" ? ">" : "<"} (${d})`;
  };
  const sameBucketLegs = state.signals
    .filter((s) => s.strikeSpec && !s.market.expired && !s.market.resolved && s.market.lEff > 0 && bucketKeyFor(s) === coh.label)
    .map((s) => ({ market: s.market, strike: s.strikeSpec!.strike, comparator: s.strikeSpec!.comparator }));
  const dutch = optimizeLadderDutchBook(sameBucketLegs);
  const monoBadge =
    coh.checkedLegs < 2
      ? `<span>Showing ${visibleCount}/${state.signals.length} pools</span>`
      : dutch.violated
        ? `<span class="warn">⚡ ${esc(dutch.kind)} Arb: +$${dutch.netProfitUsdc.toFixed(2)} (${dutch.roiPct.toFixed(1)}% ROI)</span>`
        : coh.monotonicViolations === 0
          ? `<span class="pos">✓ ${esc(coh.label)} · ${coh.checkedLegs} nested strikes monotonic</span>`
          : `<span class="warn">⚠ ${esc(coh.label)}: ${coh.monotonicViolations} small skew (&lt;=2% fee)</span>`;
  const sumStr =
    coh.checkedLegs >= 2
      ? `<span>Spread width: ${coh.topBottomSpreadPct.toFixed(1)}% (${visibleCount}/${state.signals.length} pools)</span>`
      : `<span>Filter: ${visibleCount}/${state.signals.length} shown</span>`;
  el.innerHTML = `${monoBadge}${sumStr}`;
}

function renderMarketsTable(): void {
  const wrap = document.getElementById("market-table-wrap");
  if (!wrap) return;
  if (state.signals.length === 0) {
    renderCoherenceStrip(0);
    wrap.innerHTML = `<div class="loading-card">Fetching live ${esc(state.cluster)} pm-AMM markets…</div>`;
    return;
  }
  const filtered = state.filterPerpOnly ? state.signals.filter((s) => s.strikeSpec !== null) : state.signals;
  const displaySignals = filtered.length > 0 ? filtered : state.signals;
  renderCoherenceStrip(displaySignals.length);
  const rows = displaySignals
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
        renderLvrCharts();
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
  let impactWarnHtml = "";
  let liveQuoteOut = 0;
  let liveQuoteFee = 0;
  let liveMinOut = 0;
  if (!m.resolved && !m.expired && m.lEff > 0) {
    try {
      const q = quoteSwapExact(m, state.tradeDir, Math.round(state.tradeUsdc * 1e6));
      liveQuoteOut = q.outRaw / 1e6;
      liveQuoteFee = q.feeRaw / 1e6;
      liveMinOut = q.minOutputRaw;
      const isTokenToToken = state.tradeDir === "yesToNo" || state.tradeDir === "noToYes";
      const ratioText = isTokenToToken
        ? ` · Ratio: ${Number.isFinite(q.avgPrice) ? q.avgPrice.toFixed(3) : "∞"} ${state.tradeDir === "yesToNo" ? "NO/YES" : "YES/NO"}`
        : Number.isFinite(q.avgPrice)
          ? ` · Avg: $${q.avgPrice.toFixed(3)}`
          : "";
      const dustText = q.outRaw === 0 ? ` · <span class="warn">Dust &lt; 1 micro-unit (0 out)</span>` : "";
      quoteHtml = `
        <div class="preview-strip">
          Est. Out: <strong>${liveQuoteOut.toFixed(3)} tokens</strong> · Fee: $${liveQuoteFee.toFixed(3)}${ratioText} ·
          Post-Trade YES: <strong>${(q.priceAfter * 100).toFixed(2)}%</strong> · MinOut (1% slip): ${liveMinOut} raw${dustText}
        </div>`;
      if (q.priceImpactAbs >= 0.05) {
        impactWarnHtml = `<div class="impact-warn">⚠ High curve impact (${(q.priceImpactAbs * 100).toFixed(1)}% shift to ${(q.priceAfter * 100).toFixed(1)}% YES) — click Use Optimal</div>`;
      }
    } catch {
      quoteHtml = `<div class="muted">Quote unavailable for current size.</div>`;
    }
  }

  const hedgeAsset = sig.strikeSpec?.asset ?? "SOL";
  const hoursLeft = Math.max(m.secondsLeft / 3600, 1);
  const totalHrs = Math.max((m.endTs - m.startTs) / 3600, hoursLeft);
  const hedgeExec = recommendPerpHedgeExecution({
    rawPerpHedgeUnits: sig.arbPlan.perpHedgeUnits,
    spotPrice: sig.perp?.markPrice ?? 0,
    tokensOutFaceUsdc: sig.arbPlan.expectedTokensOut,
    remainingHours: hoursLeft,
    totalHorizonHours: totalHrs,
  });
  const hedgeUnitsDisplay = hedgeExec.recommendedUnits;
  const hedgeDir = hedgeUnitsDisplay < 0 ? "SHORT" : "LONG";
  const hedgeCost = computeJupiterHedgeCost({ ...sig.arbPlan, perpHedgeUnits: hedgeUnitsDisplay }, sig.perp, hoursLeft);
  const proof = state.seededProofs.get(m.address);
  const proofLinks: string[] = [];
  const clArg = state.cluster === "mainnet" ? "mainnet-beta" : "devnet";
  if (proof?.txSig) proofLinks.push(`<a href="${esc(solscanTxUrl(proof.txSig, clArg))}" target="_blank" rel="noreferrer">Create Tx ↗</a>`);
  if (proof?.swapTx) proofLinks.push(`<a href="${esc(solscanTxUrl(proof.swapTx, clArg))}" target="_blank" rel="noreferrer">Swap Tx ↗</a>`);
  if (proof?.lpTx) proofLinks.push(`<a href="${esc(solscanTxUrl(proof.lpTx, clArg))}" target="_blank" rel="noreferrer">LP Tx ↗</a>`);
  const proofHtml = proofLinks.length ? `<div class="proof-badges">${proofLinks.join("")}</div>` : "";
  const canTrade = state.cluster === "devnet" || Boolean(state.connectedWallet);
  const disabledAttr = !canTrade || m.resolved || m.expired ? "disabled" : "";
  const tradeDisabledHint = !canTrade
    ? `<div class="muted">Connect Phantom / Solflare for mainnet or switch to Devnet above for 1-tap zero-cost execution.</div>`
    : "";

  body.innerHTML = `
    <div><strong>${esc(m.name || `Market #${m.marketId}`)}</strong><br/><span class="muted mono">${esc(m.address)}</span>${proofHtml}</div>
    <div class="stat-grid">
      <div class="stat-box"><span>Accrued pm-AMM Price</span><strong>${(m.priceYes * 100).toFixed(2)}% YES</strong></div>
      <div class="stat-box"><span>Perp Fair t₈ (M7 Vol)</span><strong>${sig.strikeSpec ? `${(sig.fairProbYes * 100).toFixed(2)}%` : "Non-strike"}</strong></div>
      <div class="stat-box"><span>Optimal Swap EV (Net Jup)</span><strong class="${hedgeCost.netAfterHedgeEvUsd > 0 ? "pos" : ""}">$${sig.arbPlan.netExpectedProfitUsdc.toFixed(2)} ($${hedgeCost.netAfterHedgeEvUsd.toFixed(2)} net)</strong></div>
      <div class="stat-box"><span>${esc(hedgeExec.hedgeModeLabel)}</span><strong>${Math.abs(hedgeUnitsDisplay) > 1e-4 ? `${hedgeDir} ${Math.abs(hedgeUnitsDisplay).toFixed(4)} ${hedgeAsset} (-$${hedgeCost.totalHedgeCostUsd.toFixed(2)})` : "Flat"}</strong></div>
      <div class="stat-box"><span>Daily Uniform LVR</span><strong>$${m.dailyLvrUsdc.toFixed(2)} (${m.dailyLvrPct.toFixed(2)}%/d)</strong></div>
      <div class="stat-box"><span>Effective Liquidity L_eff</span><strong>${(m.lEff / 1e6).toFixed(1)}</strong></div>
    </div>
    <div class="grid-2">
      <label>Direction
        <select id="sel-trade-dir">
          <option value="usdcToYes" ${state.tradeDir === "usdcToYes" ? "selected" : ""}>mUSDC → YES (2% fee)</option>
          <option value="usdcToNo" ${state.tradeDir === "usdcToNo" ? "selected" : ""}>mUSDC → NO (2% fee)</option>
          <option value="yesToUsdc" ${state.tradeDir === "yesToUsdc" ? "selected" : ""}>YES → mUSDC (2% fee)</option>
          <option value="noToUsdc" ${state.tradeDir === "noToUsdc" ? "selected" : ""}>NO → mUSDC (2% fee)</option>
          <option value="yesToNo" ${state.tradeDir === "yesToNo" ? "selected" : ""}>YES → NO (0% fee)</option>
          <option value="noToYes" ${state.tradeDir === "noToYes" ? "selected" : ""}>NO → YES (0% fee)</option>
        </select>
      </label>
      <label>Amount (mUSDC / Tokens)
        <div class="amt-row">
          <input id="inp-trade-amt" type="number" min="0.001" max="500" step="0.001" value="${state.tradeUsdc}" />
          ${sig.arbPlan.optimalUsdcIn > 0 ? `<button id="btn-use-optimal" class="btn-mini" type="button">Optimal $${sig.arbPlan.optimalUsdcIn < 1 ? sig.arbPlan.optimalUsdcIn.toFixed(2) : sig.arbPlan.optimalUsdcIn.toFixed(0)}</button>` : ""}
        </div>
      </label>
    </div>
    ${quoteHtml}
    ${impactWarnHtml}
    <div class="grid-2">
      <button id="btn-exec-swap" class="action-btn primary" type="button" ${disabledAttr}>Execute Swap</button>
      <button id="btn-exec-lp" class="action-btn secondary" type="button" ${disabledAttr}>Deposit LP ($${state.tradeUsdc})</button>
    </div>
    <div class="grid-2">
      <button id="btn-exec-redeem" class="action-btn ghost" type="button" ${disabledAttr}>Redeem Pair ($${state.tradeUsdc})</button>
      <button id="btn-exec-withdraw" class="action-btn ghost" type="button" ${!canTrade ? "disabled" : ""}>${m.resolved ? "Claim Winnings" : "Withdraw All LP"}</button>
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
  document.getElementById("btn-use-optimal")?.addEventListener("click", () => {
    if (sig.arbPlan.optimalUsdcIn > 0 && sig.arbPlan.direction) {
      state.tradeDir = sig.arbPlan.direction;
      state.tradeUsdc = sig.arbPlan.optimalUsdcIn;
      renderTicket();
    }
  });

  document.getElementById("btn-exec-swap")?.addEventListener("click", () => void executeDevnetSwap(m, liveMinOut));
  document.getElementById("btn-exec-lp")?.addEventListener("click", () => void executeDevnetLp(m));
  document.getElementById("btn-exec-redeem")?.addEventListener("click", () => void executeDevnetRedeem(m));
  document.getElementById("btn-exec-withdraw")?.addEventListener("click", () =>
    void (m.resolved ? executeDevnetClaim(m) : executeDevnetWithdraw(m)),
  );
}

async function executeDevnetSwap(m: AccruedMarketState, minOutRaw: number): Promise<void> {
  const client = activeClient();
  if (!client) return;
  try {
    const marketPk = new PublicKey(m.address);
    const amountInRaw = Math.round(state.tradeUsdc * 1e6);
    if (amountInRaw <= 0 || minOutRaw <= 0) {
      addTxLog({ label: `Swap size $${state.tradeUsdc} yields 0 micro-units (increase amount)`, cluster: state.cluster });
      return;
    }
    addTxLog({ label: `Re-accruing & submitting ${state.tradeDir} ($${state.tradeUsdc}) on #${m.marketId}…`, cluster: state.cluster });
    const liveAcc = await client.fetchMarket(marketPk).catch(() => null);
    const freshMin = liveAcc
      ? quoteSdkMarketSwap(m.address, liveAcc, state.tradeDir, amountInRaw, 100, Math.floor(Date.now() / 1000)).minOutputRaw
      : Math.floor(minOutRaw * 0.98);
    if (freshMin <= 0) {
      addTxLog({ label: `Swap amount too small after accrual (0 micro-units out)`, cluster: state.cluster });
      return;
    }
    const sig = await client.send.swap(marketPk, state.tradeDir, amountInRaw, freshMin);
    addTxLog({ label: `Swap confirmed on #${m.marketId}`, sig, cluster: state.cluster });
    await refreshAll();
  } catch (e) {
    addTxLog({ label: "Swap failed", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
  }
}

async function executeDevnetLp(m: AccruedMarketState): Promise<void> {
  const client = activeClient();
  if (!client) return;
  try {
    addTxLog({ label: `Depositing $${state.tradeUsdc} LP on #${m.marketId}…`, cluster: state.cluster });
    const sig = await client.send.depositLiquidity(new PublicKey(m.address), state.tradeUsdc);
    addTxLog({ label: `LP Deposit confirmed on #${m.marketId}`, sig, cluster: state.cluster });
    await refreshAll();
  } catch (e) {
    addTxLog({ label: "LP Deposit failed", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
  }
}

async function executeDevnetRedeem(m: AccruedMarketState): Promise<void> {
  const client = activeClient();
  if (!client) return;
  try {
    addTxLog({ label: `Redeeming ${state.tradeUsdc} YES+NO pair on #${m.marketId}…`, cluster: state.cluster });
    const sig = await client.send.redeemPair(new PublicKey(m.address), Math.round(state.tradeUsdc * 1e6));
    addTxLog({ label: `Pair redeemed on #${m.marketId}`, sig, cluster: state.cluster });
    await refreshAll();
  } catch (e) {
    addTxLog({ label: "Redeem pair failed", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
  }
}

async function executeDevnetWithdraw(m: AccruedMarketState): Promise<void> {
  const client = activeClient();
  if (!client) return;
  try {
    const marketPk = new PublicKey(m.address);
    const lpPos = await client.fetchLpPosition(marketPk, activeOwner());
    if (!lpPos || lpPos.shares.isZero()) {
      addTxLog({ label: `No LP shares owned on #${m.marketId}`, cluster: state.cluster });
      return;
    }
    addTxLog({ label: `Withdrawing full LP position (I80F48 shares) on #${m.marketId}…`, cluster: state.cluster });
    const sig = await client.send.withdrawLiquidity(marketPk, lpPos.shares);
    addTxLog({ label: `LP withdrawn on #${m.marketId}`, sig, cluster: state.cluster });
    await refreshAll();
  } catch (e) {
    addTxLog({ label: "Withdraw LP failed", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
  }
}

async function executeDevnetClaim(m: AccruedMarketState): Promise<void> {
  const client = activeClient();
  if (!client) return;
  try {
    addTxLog({ label: `Claiming winnings on #${m.marketId}…`, cluster: state.cluster });
    const sig = await client.send.claimWinnings(new PublicKey(m.address));
    addTxLog({ label: `Claimed winnings on #${m.marketId}`, sig, cluster: state.cluster });
    await refreshAll();
  } catch (e) {
    addTxLog({ label: "Claim failed", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
  }
}

function renderLvrCharts(): void {
  const wrap = document.getElementById("lvr-chart-wrap");
  if (!wrap) return;
  const rows = compareAmmLvrCurves(state.lvrPoolUsdc, state.lvrHoursLeft);
  const maxVal = Math.max(...rows.map((r) => Math.max(r.pmAmmValueUsdc, r.cpmmValueUsdc)), 1);
  const maxLvr = Math.min(200, Math.max(...rows.map((r) => Math.max(r.cpmmDailyLvrPct, r.lmsrDailyLvrPct)), 5));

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
  const lmsrLvrPath = pathFor(rows.map((r) => r.lmsrDailyLvrPct), maxLvr);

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
      <h4>Daily LVR (%/day): pm-AMM ${midRow.pmAmmDailyLvrPct.toFixed(1)}% vs CPMM ${edgeRow.cpmmDailyLvrPct.toFixed(1)}% &amp; LMSR ${edgeRow.lmsrDailyLvrPct.toFixed(1)}%</h4>
      <svg viewBox="0 0 ${W} ${H}" width="100%" height="150">
        <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="#334155" />
        <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${H - pad}" stroke="#334155" />
        <path d="${cpLvrPath}" fill="none" stroke="#f43f5e" stroke-width="2.2" />
        <path d="${lmsrLvrPath}" fill="none" stroke="#f59e0b" stroke-width="2" stroke-dasharray="4 3" />
        <path d="${pmLvrPath}" fill="none" stroke="#14f195" stroke-width="2.5" />
        <text x="${pad}" y="16" fill="#14f195" font-size="9.5">pm-AMM Uniform</text>
        <text x="${W * 0.43}" y="16" fill="#f59e0b" font-size="9.5">LMSR</text>
        <text x="${W - 92}" y="16" fill="#f43f5e" font-size="9.5">CPMM Bleed</text>
        <text x="${pad}" y="${H - 8}" fill="#94a3b8" font-size="10">P=10%</text>
        <text x="${W / 2 - 12}" y="${H - 8}" fill="#94a3b8" font-size="10">50%</text>
        <text x="${W - 44}" y="${H - 8}" fill="#94a3b8" font-size="10">90%</text>
      </svg>
    </div>`;

  const stressWrap = document.getElementById("lp-stress-wrap");
  if (!stressWrap) return;
  const activeSig = state.signals.find((s) => s.market.address === state.selectedAddress && s.strikeSpec)
    ?? state.signals.find((s) => s.strikeSpec);
  const btAsset: CryptoAsset = activeSig?.strikeSpec?.asset ?? "SOL";
  const btPerp = state.telemetries[btAsset];
  const btStrike = activeSig?.strikeSpec?.strike ?? Math.round(btPerp.markPrice * 1.04);
  const btComp = activeSig?.strikeSpec?.comparator ?? "above";
  const btHorizon = activeSig ? Math.max(activeSig.market.secondsLeft / 3600, 2) : state.lvrHoursLeft;
  const bt = runLpHedgeStressBacktest({
    poolUsdc: state.lvrPoolUsdc,
    markPrice: btPerp.markPrice,
    strike: btStrike,
    comparator: btComp,
    horizonHours: btHorizon,
    volatility: selectHorizonAnnualVol(btPerp, btHorizon),
    fundingAprPct: 0,
    elapsedFrac: state.lvrElapsedPct / 100,
  });
  const hedgeDirTxt = bt.lpDeltaHedgeUnits >= 0 ? `LONG ${bt.lpDeltaHedgeUnits.toFixed(3)}` : `SHORT ${Math.abs(bt.lpDeltaHedgeUnits).toFixed(3)}`;
  const stressRows = bt.scenarios
    .map((sc) => {
      const advCls = sc.pmVsCpmmUsdc >= 0 ? "pos" : "neg";
      return `
        <tr>
          <td class="mono">${sc.spotShockPct > 0 ? "+" : ""}${sc.spotShockPct}%</td>
          <td class="mono">$${sc.shockedSpot >= 1000 ? sc.shockedSpot.toFixed(0) : sc.shockedSpot.toFixed(2)}</td>
          <td class="mono">${(sc.fairProbYes * 100).toFixed(1)}%</td>
          <td class="mono">$${sc.pmAmmValueUsdc.toFixed(1)}</td>
          <td class="mono">$${sc.cpmmValueUsdc.toFixed(1)}</td>
          <td class="mono">$${sc.hedgedPmAmmValueUsdc.toFixed(1)} (${sc.hedgedPnlPct >= 0 ? "+" : ""}${sc.hedgedPnlPct.toFixed(1)}%)</td>
          <td class="mono ${advCls}">${sc.pmVsCpmmUsdc >= 0 ? "+" : ""}$${sc.pmVsCpmmUsdc.toFixed(1)}</td>
        </tr>`;
    })
    .join("");
  const lpBk = computeLpBreakevenMetrics({ poolValueUsdc: state.lvrPoolUsdc, remainingHours: btHorizon });
  stressWrap.innerHTML = `
    <div class="stress-head">
      <h4>LP + Perp Delta-Hedge Stress Backtest (${esc(btAsset)} ${btComp === "above" ? ">" : "<"} $${btStrike} · ${btHorizon.toFixed(0)}h TTL · ${state.lvrElapsedPct}% Elapsed)</h4>
      <span class="muted mono">Capped LP Hedge: ${esc(hedgeDirTxt)} ${esc(btAsset)} · P₀ ${(bt.initialProbYes * 100).toFixed(1)}%</span>
    </div>
    <table>
      <thead>
        <tr><th>Spot Shock</th><th>Spot</th><th>Fair t₈</th><th>pm-AMM LP</th><th>CPMM LP</th><th>Hedged pm-AMM</th><th>pm-AMM vs CPMM</th></tr>
      </thead>
      <tbody>${stressRows}</tbody>
    </table>
    <div class="muted mono" style="margin-top:6px;">
      LP 2%-Fee Breakeven Turnover (${btHorizon.toFixed(0)}h): <strong>${lpBk.reqTurnoverEmp.toFixed(2)}x/d emp</strong> (${lpBk.reqTurnoverTheo.toFixed(2)}x theo) · Needed 24h Vol: <strong>$${lpBk.reqDailyVolumeEmpUsdc.toFixed(0)}</strong> vs ${lpBk.empNetBleedPctPerDay.toFixed(2)}%/d net bleed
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
  const modelVol = selectHorizonAnnualVol(perp, hours);
  const m = studentT8DigitalCall(
    perp.markPrice,
    strike,
    hours / (365 * 24),
    modelVol,
    0,
  );
  const prob = comp === "above" ? m.probability : 1 - m.probability;
  const bps = Math.min(9900, Math.max(100, Math.round(prob * 10_000)));
  prev.textContent = `${asset} Mark $${perp.markPrice.toFixed(2)} | M7 Vol ${(modelVol * 100).toFixed(1)}% -> Fair t₈ = ${(prob * 100).toFixed(1)}% (${bps} bps)`;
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
    for (const s of seeded) state.seededProofs.set(s.pda, s);
    if (state.cluster === "devnet") {
      if (state.txLogs.length === 0) {
        addTxLog({
          label: "Verified Devnet pm-AMM Faucet Receipt (1,000 mUSDC)",
          sig: "2e5TQdZjLi3QYDqv4kQjLvJ6MHmFM2KMXAp6YNB5XFnGy1LVE1NxqdtcecFyZwqEByLUXgdA4gvbtp5sBNEsxTdf",
          cluster: "devnet",
        });
        addTxLog({
          label: "Verified Devnet pm-AMM Probe Faucet (1,000 mUSDC)",
          sig: "2TZdFkrfhL3avNJpqa5srSGNb2ptpuHtBrXsvK5zLZo17jpcvbm953dUqQb2gb2rc786md15N5YeWmjxUcKo25ue",
          cluster: "devnet",
        });
        for (const s of seeded) {
          if (s.txSig) addTxLog({ label: `Created #${s.marketId}: ${s.name}`, sig: s.txSig, cluster: "devnet" });
          if (s.swapTx) addTxLog({ label: `Verified Swap on #${s.marketId}`, sig: s.swapTx, cluster: "devnet" });
          if (s.lpTx) addTxLog({ label: `Verified LP Deposit on #${s.marketId}`, sig: s.lpTx, cluster: "devnet" });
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
      try {
        loaded = await fetchMarketsBatched(client, mainPdas, 10);
      } catch {
        const fbConn = new Connection(SOLANA_CLUSTERS.mainnet.fallbackRpc, {
          commitment: "confirmed",
          disableRetryOnRateLimit: true,
        });
        const fbClient = PmAmmClient.readOnly(fbConn, cfg.programId, cfg.usdcMint);
        loaded = await fetchMarketsBatched(fbClient, mainPdas, 10);
      }
    }
  } catch (e) {
    addTxLog({ label: "Market RPC fetch warning", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
  }

  const accruedList: AccruedMarketState[] = loaded
    .map((entry) => sdkMarketToAccruedState(entry.pubkey, entry.account, nowSecs))
    .filter((m) =>
      state.customPdas.includes(m.address)
        ? true
        : !m.resolved && !m.expired && m.lEff > 0 && m.x > 0 && m.y > 0 && m.poolValueUsdc > 0,
    );
  accruedList.sort((a, b) => {
    const aStrike = parseCryptoStrikeQuestion(a.name) ? 1 : 0;
    const bStrike = parseCryptoStrikeQuestion(b.name) ? 1 : 0;
    if (aStrike !== bStrike) return bStrike - aStrike;
    return a.endTs - b.endTs;
  });
  const computed = accruedList.map((m) => analyzeMarketWithPerp(m, state.telemetries));
  if (computed.length > 0) {
    state.signals = computed;
    state.cachedSignals[state.cluster] = computed;
  } else if (state.cachedSignals[state.cluster].length > 0) {
    state.signals = state.cachedSignals[state.cluster];
  } else {
    state.signals = [];
  }
  if (!state.selectedAddress && state.signals[0]) {
    state.selectedAddress = state.signals[0].market.address;
  }
  renderMarketsTable();
  renderTicket();
  renderLvrCharts();
}

async function refreshAll(): Promise<void> {
  state.telemetries = await fetchAllPerpTelemetry();
  renderPerpStrip();
  renderLaunchPreview();
  await refreshWalletBalances();
  await loadMarkets();
}

async function init(): Promise<void> {
  state.burnerClient = createBurnerPmAmmClient(state.devnetConn, state.burnerKp);
  renderPerpStrip();
  renderWalletStatus();
  renderLvrCharts();
  renderLaunchPreview();
  renderTxLog();

  const solflareLink = document.getElementById("link-solflare-mobile") as HTMLAnchorElement | null;
  if (solflareLink) {
    const rawHref = globalThis.location?.href ?? "";
    const appUrl = rawHref.startsWith("http") ? rawHref : "https://pie527645-cloud.github.io/solscope-pm-amm/";
    const appOrigin = rawHref.startsWith("http") ? globalThis.location.origin : "https://pie527645-cloud.github.io";
    solflareLink.href = `https://solflare.com/ul/v1/browse/${encodeURIComponent(appUrl)}?ref=${encodeURIComponent(appOrigin)}`;
  }

  document.getElementById("btn-cluster-devnet")?.addEventListener("click", () => {
    state.cluster = "devnet";
    state.selectedAddress = "";
    state.signals = [];
    renderMarketsTable();
    document.getElementById("btn-cluster-devnet")?.classList.add("active");
    document.getElementById("btn-cluster-mainnet")?.classList.remove("active");
    void refreshWalletBalances();
    void loadMarkets();
  });
  document.getElementById("btn-cluster-mainnet")?.addEventListener("click", () => {
    state.cluster = "mainnet";
    state.selectedAddress = "";
    state.signals = [];
    renderMarketsTable();
    document.getElementById("btn-cluster-mainnet")?.classList.add("active");
    document.getElementById("btn-cluster-devnet")?.classList.remove("active");
    void refreshWalletBalances();
    void loadMarkets();
  });

  document.getElementById("btn-faucet")?.addEventListener("click", async () => {
    const targetOwner = activeOwner();
    addTxLog({ label: `Requesting devnet mUSDC + SOL for ${targetOwner.toBase58().slice(0, 6)}…`, cluster: "devnet" });
    const res = await fundDevnetBurner(state.devnetConn, targetOwner);
    if (res.funded) {
      const note = res.sol > 0 ? `${res.usdc} mUSDC + ${res.sol} SOL` : `${res.usdc} mUSDC (add Devnet SOL via faucet.solana.com for tx fees)`;
      addTxLog({ label: `Faucet funded ${note}`, sig: res.signature, cluster: "devnet" });
      await refreshWalletBalances();
    } else {
      addTxLog({ label: "Faucet response", error: res.reason, cluster: "devnet" });
    }
  });

  interface InjectedWalletProvider {
    isPhantom?: boolean;
    isSolflare?: boolean;
    publicKey?: PublicKey | { toBase58(): string; toBuffer?(): Uint8Array };
    connect?: () => Promise<{ publicKey?: PublicKey } | void>;
    signTransaction?: ExternalSolanaWallet["signTransaction"];
    signAllTransactions?: ExternalSolanaWallet["signAllTransactions"];
  }
  const win = globalThis as unknown as {
    phantom?: { solana?: InjectedWalletProvider };
    solana?: InjectedWalletProvider;
    solflare?: InjectedWalletProvider;
  };
  const updateWalletButtons = (): void => {
    const phBtn = document.getElementById("btn-phantom");
    const sfBtn = document.getElementById("btn-solflare");
    if (phBtn) {
      phBtn.textContent =
        state.connectedWallet?.providerName === "Phantom"
          ? `Phantom: ${state.connectedWallet.wallet.publicKey.toBase58().slice(0, 4)}…`
          : "Connect Phantom";
    }
    if (sfBtn) {
      sfBtn.textContent =
        state.connectedWallet?.providerName === "Solflare"
          ? `Solflare: ${state.connectedWallet.wallet.publicKey.toBase58().slice(0, 4)}…`
          : "Connect Solflare";
    }
  };

  document.getElementById("btn-phantom")?.addEventListener("click", async () => {
    if (state.connectedWallet?.providerName === "Phantom") {
      state.connectedWallet = null;
      updateWalletButtons();
      await refreshWalletBalances();
      renderTicket();
      addTxLog({ label: "Disconnected Phantom — reverted to Devnet burner", cluster: state.cluster });
      return;
    }
    const ph = win.phantom?.solana ?? (win.solana?.isPhantom && !win.solana?.isSolflare ? win.solana : undefined);
    if (!ph?.connect) {
      addTxLog({ label: "Phantom extension not detected — using zero-popup devnet burner wallet", cluster: "devnet" });
      return;
    }
    try {
      const resp = await ph.connect();
      const rawPk = (resp && typeof resp === "object" && "publicKey" in resp ? resp.publicKey : undefined) ?? ph.publicKey;
      if (!rawPk || !ph.signTransaction) throw new Error("Phantom provider missing publicKey or signTransaction");
      const pk = rawPk instanceof PublicKey ? rawPk : new PublicKey(rawPk.toBase58());
      state.connectedWallet = {
        providerName: "Phantom",
        wallet: {
          publicKey: pk,
          signTransaction: ph.signTransaction.bind(ph),
          signAllTransactions: ph.signAllTransactions?.bind(ph),
        },
      };
      updateWalletButtons();
      await refreshWalletBalances();
      renderTicket();
      addTxLog({ label: `Phantom connected: ${pk.toBase58().slice(0, 8)}…`, cluster: state.cluster });
    } catch (e) {
      addTxLog({ label: "Phantom connect cancelled", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
    }
  });

  document.getElementById("btn-solflare")?.addEventListener("click", async () => {
    if (state.connectedWallet?.providerName === "Solflare") {
      state.connectedWallet = null;
      updateWalletButtons();
      await refreshWalletBalances();
      renderTicket();
      addTxLog({ label: "Disconnected Solflare — reverted to Devnet burner", cluster: state.cluster });
      return;
    }
    const sf = win.solflare?.isSolflare || win.solflare?.connect ? win.solflare : undefined;
    if (!sf?.connect) {
      addTxLog({ label: "Solflare extension not detected — open Solflare Mobile ↗ or use Devnet burner", cluster: "devnet" });
      return;
    }
    try {
      const resp = await sf.connect();
      const rawPk = (resp && typeof resp === "object" && "publicKey" in resp ? resp.publicKey : undefined) ?? sf.publicKey;
      if (!rawPk || !sf.signTransaction) throw new Error("Solflare provider missing publicKey or signTransaction");
      const pk = rawPk instanceof PublicKey ? rawPk : new PublicKey(rawPk.toBase58());
      state.connectedWallet = {
        providerName: "Solflare",
        wallet: {
          publicKey: pk,
          signTransaction: sf.signTransaction.bind(sf),
          signAllTransactions: sf.signAllTransactions?.bind(sf),
        },
      };
      updateWalletButtons();
      await refreshWalletBalances();
      renderTicket();
      addTxLog({ label: `Solflare connected: ${pk.toBase58().slice(0, 8)}…`, cluster: state.cluster });
    } catch (e) {
      addTxLog({ label: "Solflare connect cancelled", error: e instanceof Error ? e.message : String(e), cluster: state.cluster });
    }
  });

  document.getElementById("btn-filter-perp")?.addEventListener("click", () => {
    state.filterPerpOnly = !state.filterPerpOnly;
    const btn = document.getElementById("btn-filter-perp");
    if (btn) btn.textContent = state.filterPerpOnly ? "Perp-Linked Only" : "All Pools";
    renderMarketsTable();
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
  document.getElementById("rng-lvr-elapsed")?.addEventListener("input", (ev) => {
    state.lvrElapsedPct = Number((ev.target as HTMLInputElement).value);
    const lbl = document.getElementById("lbl-lvr-elapsed");
    if (lbl) lbl.textContent = String(state.lvrElapsedPct);
    renderLvrCharts();
  });

  document.getElementById("launch-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const devClient = state.connectedWallet
      ? createWalletPmAmmClient(state.devnetConn, state.connectedWallet.wallet, "devnet")
      : state.burnerClient;
    if (!devClient) return;
    const asset = (document.getElementById("launch-asset") as HTMLSelectElement).value as CryptoAsset;
    const comp = (document.getElementById("launch-comp") as HTMLSelectElement).value;
    const strike = Number((document.getElementById("launch-strike") as HTMLInputElement).value);
    const hours = Number((document.getElementById("launch-hours") as HTMLInputElement).value);
    const depositUsdc = Number((document.getElementById("launch-deposit") as HTMLInputElement).value);
    const perp = state.telemetries[asset];
    const m = studentT8DigitalCall(perp.markPrice, strike, hours / (365 * 24), selectHorizonAnnualVol(perp, hours), 0);
    const prob = comp === "above" ? m.probability : 1 - m.probability;
    const initialPriceBps = Math.min(9900, Math.max(100, Math.round(prob * 10_000)));
    const name = `${asset} ${comp === "above" ? ">" : "<"} $${strike} in ${hours}h`.slice(0, 64);

    try {
      addTxLog({ label: `Creating market "${name}" (${depositUsdc} mUSDC)…`, cluster: "devnet" });
      const res = await devClient.send.createMarket({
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
