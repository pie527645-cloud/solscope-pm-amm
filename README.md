# SolScope — Trade Solana Perp Price Events on `pm-AMM` Without `SlippageExceeded`

**One-tap Solana Perps × Paradigm `pm-AMM` prediction terminal, delta-hedge calculator, and Uniform LVR analytics studio (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`).**

> Live Demo: https://pie527645-cloud.github.io/solscope-pm-amm/ · Built for the Solana Foundation *Perps & Prediction Markets* Hackathon & PREDICT `pm-AMM` Track

---

## Try It in Two Minutes

| Step | Action in the Live Terminal | What You Should See |
| --- | --- | --- |
| **1** | Open the [Live App](https://pie527645-cloud.github.io/solscope-pm-amm/) (`Devnet` active by default) | Live `SOL` / `BTC` / `ETH` Pacifica 1h-funding + Jupiter Perps utilization + Jupiter Price v3 liquidity + accrued `pm-AMM` Devnet pools |
| **2** | Click any strike market (e.g. `BTC > $56,000`) -> click **Optimal** | Exact `L_eff = L0*sqrt(T-t)` swap quote (`2%` fee, `1%` MinOut), `>5%` curve impact protection, net EV, and **Jupiter Perps Delta Hedge** cost |
| **3** | Switch to **Mainnet** or adjust **Pool ($)** / **Hours Left** / **Elapsed Decay** sliders | Constant daily `pm-AMM` LVR vs exploding tail bleed on CPMM & LMSR + 7-scenario **LP + Perp Delta-Hedge Stress Backtest** |
| **4** | Click **+ Faucet 1,000 mUSDC** -> **Execute Swap** *(Devnet burner)* | Zero-popup on-chain tx links on Solscan (`CU.HEAVY = 1.4M` CU, idempotent YES/NO ATAs) |

---

## What Is Real, With On-Chain Receipts

| Claim / Capability | Verified Evidence & Solana Identifiers |
| --- | --- |
| **Target Program (`pm-AMM`)** | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (shared program ID across Devnet & Mainnet) |
| **Devnet mUSDC Mint & Faucet Receipts** | Mint [`3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`](https://solscan.io/token/3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ?cluster=devnet) · Verified faucet txs [`2e5TQdZj...sxTdf`](https://solscan.io/tx/2e5TQdZjLi3QYDqv4kQjLvJ6MHmFM2KMXAp6YNB5XFnGy1LVE1NxqdtcecFyZwqEByLUXgdA4gvbtp5sBNEsxTdf?cluster=devnet) & [`2TZdFkrf...Ko25ue`](https://solscan.io/tx/2TZdFkrfhL3avNJpqa5srSGNb2ptpuHtBrXsvK5zLZo17jpcvbm953dUqQb2gb2rc786md15N5YeWmjxUcKo25ue?cluster=devnet) (`1,000` mUSDC minted each) |
| **On-Chain Swap Compute Budget** | Measured live Devnet `Swap` tx `5wjL8k...dLj7C` consuming `579,762` CU (`566,438` in `Swap` alone); enforced `CU.HEAVY` (`1,400,000` CU) via `@pm-amm/sdk` `client.send.*` |
| **Solana-Native Perps & Spot Telemetry** | Browser CORS (`200 OK`) reads from Pacifica Perps (`api.pacifica.fi/api/v1/info/prices` + 168h 1h klines), Jupiter Perps (`perps-api.jup.ag/v1/pool-info` + `/market-stats`), and Jupiter Price v3 (`api.jup.ag/price/v3`), with Binance FAPI & CoinGecko fallbacks |
| **Mainnet Pools & Bit-Exact Verification** | Chunked `Anchor fetchMultiple` (`10` PDAs/batch) over all `25` active Mainnet pools (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`); `<= 2` micro-unit swap parity verified against live Mainnet txs `5hZv4jga` (`yesToUsdc`: `960,398` on-chain vs `960,397` quoted, fee `19,599`) and `4rNoChb1` (`usdcToYes`: `1,942,098` vs `1,942,096`), `3LLtqwLp` (`I80F48` LP withdraw), and `4BtwE7ek` (`redeemPair`) |
| **Multi-Strike Coherence & Empirical Backtests** | Closed-form Gaussian `optimizeLadderDutchBook` (`MONOTONE_PAIR` / `LADDER_MULTI` / `1+(N-1)*2%` partition solver); `95,040`-eval `M7` Student-t8 + Garman-Klass vol calibration (`-51.6 bps` Log Loss, `+$785k` H2H EV vs `M0`), `4h` pin-freeze delta-hedge (`-65%` MaxDD), and `2.77x–17.9x` empirical LP turnover breakeven |

---

## Truth Boundary (What Works Live vs. Fallback)

- **Devnet Trading & Pool Creation:** Real Solana Devnet transactions via zero-popup `localStorage` burner (`@pm-amm/sdk` `send.swap`, `send.depositLiquidity`, `send.redeemPair`, `send.withdrawLiquidity`, `send.claimWinnings`, `send.createMarket`) or Phantom. *Note:* `pm-amm-devnet.vercel.app/api/faucet` mints `1,000` mUSDC permissionlessly (`solSkipped: "reserve"` when its SOL reserve is empty), and public `api.devnet.solana.com` `requestAirdrop` currently returns HTTP `410`; a burner needs Devnet SOL (`faucet.solana.com`) to pay transaction fees.
- **Mainnet Cluster:** Strictly read-only pool valuation, Anchor `I80F48` (`2^48` fractional scale) reserve accrual, and Perp-edge scanning.
- **Perps Fair-Value Feeds:** Live Solana-native Pacifica Perps mark/oracle/1h-funding + 168h hourly candles, Jupiter Perps L/S pool utilization & borrow rates, and Jupiter Price v3 DEX pool liquidity stream directly in the browser with zero API keys (falling back cleanly to Binance FAPI -> CoinGecko -> snapshot).
- **Hedging & Stress Backtest:** Computes optimal swap budget, Jupiter Perps hedge open fee (`0.06%`) + hourly borrow drag, and a capped `0.35x` delta-hedged LP stress test across `[-25%, +25%]` spot shocks without auto-routing mainnet collateral.

---

## Architecture

```mermaid
flowchart LR
  P["Pacifica Perps (1h Funding + 168h Klines)"] --> PF["perpFairValue.ts\nPhi(d2), 7d RV, Delta Hedge"]
  J["Jupiter Perps Pool Info + Price v3"] --> PF
  RPC["Solana RPC (Devnet / Mainnet)\nGV1FM...N16y Chunked fetchMultiple"] --> PM["pmAmmEngine.ts\nI80F48 Accrual L_eff = L0*sqrt(T-t)"]
  PF --> OPT["Golden-Section EV Optimizer\n(2% pm-AMM fee + Jupiter hedge cost)"]
  PM --> OPT
  OPT --> UI["Static GitHub Pages Terminal\n(Burner Wallet + LVR/LMSR + LP Stress + CLI)"]
```

## Why `pm-AMM` Beats CPMM, LMSR, and Order Books for Perp Strikes

| Mechanism | Liquidity Near Tails (`P -> 0 / 1`) | Arbitrage Bleed (`LVR`) | Expiry Decay Handling |
| --- | --- | --- | --- |
| **CPMM (`x*y=k`)** | Capital spread flat -> thin mid-range | Explodes at tails (`1 / P(1-P)`) | None (manual LP pull) |
| **LMSR** | Bounded loss `b*ln(2)` -> shallow depth | Rises sharply at tails (`1 / (P(1-P) H_2(P))`) | None |
| **Order Book** | Requires active MM quoting 24/7 | Adverse selection on news spikes | Cancel/replace latency |
| **Paradigm `pm-AMM`** | Gaussian `L_eff * phi(Phi^-1(P))` concentrated around 50% | **Uniform daily LVR** across all prices | Automatic `L_eff = L_0 * sqrt(T - t)` accrual |

## Quickstart & Tests

```bash
npm install
npm test                    # deterministic Gaussian, I80F48, swap, EV & LP stress tests
npm run build:web           # bundles src/web/app.ts -> docs/assets/app.js
npm run cli -- arb --asset SOL --strike 62 --hours 48 --amm-price 0.38 --liquidity 250
npm run cli -- onchain --cluster mainnet
npm run cli -- backtest --asset SOL --strike 62 --pool 1000 --hours 48 --elapsed 0.5
```

See [`docs/seeded-markets.json`](docs/seeded-markets.json) for all `25` active Mainnet pools and top `30` active Devnet crypto-strike pools (`55` total, `0` empty/expired pools, `6` complete strike ladders) on `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`.

## License

MIT
