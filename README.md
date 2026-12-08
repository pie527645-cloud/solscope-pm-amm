# SolScope — Trade Solana Perp Price Events on `pm-AMM` Without `SlippageExceeded`

**One-tap Solana Perps × Paradigm `pm-AMM` prediction terminal, delta-hedge calculator, and Uniform LVR analytics studio (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`).**

> **Live App:** https://pie527645-cloud.github.io/solscope-pm-amm/ · **Pitch Video (720p MP4):** [solscope_pitch_tour.mp4](https://github.com/pie527645-cloud/solscope-pm-amm/releases/download/v2.1-demo/solscope_pitch_tour.mp4) · **Technical Video (720p MP4):** [solscope_tech_tour.mp4](https://github.com/pie527645-cloud/solscope-pm-amm/releases/download/v2.1-demo/solscope_tech_tour.mp4) · Built for the Solana Foundation *Perps & Prediction Markets* Hackathon & PREDICT *pm-AMM* Track

![SolScope Terminal — Live Phoenix, Jupiter Perps & Kraken Telemetry, Curve Quoter & Uniform LVR Lab](docs/assets/solscope-hero.png)

---

## Try It in Two Minutes

| Step | Action in the Live Terminal | What You Should See |
| --- | --- | --- |
| **1** | Open the [Live App](https://pie527645-cloud.github.io/solscope-pm-amm/) (`Devnet` active by default) | Live `SOL` / `BTC` / `ETH` Phoenix Perps + Jupiter Perps + Jupiter Price v3 telemetry, Kraken 720h OHLC vols, and accrued `pm-AMM` Devnet pools |
| **2** | Click any strike market (e.g. `BTC > $56,000`) -> click **Optimal** | Exact `L_eff = L0*sqrt(T-t)` swap quote (`2%` fee, `1%` MinOut), `>5%` curve impact protection, net EV, and **Jupiter Perps Delta Hedge** cost |
| **3** | Switch to **Mainnet** or adjust **Pool ($)** / **Hours Left** / **Elapsed Decay** sliders | Constant daily `pm-AMM` LVR vs exploding tail bleed on CPMM & LMSR + 7-scenario **LP + Perp Delta-Hedge Stress Backtest** |
| **4** | Click **+ Faucet 1,000 mUSDC** -> **Execute Swap** *(Devnet burner)* | Zero-popup on-chain tx links on Solscan (`CU.HEAVY = 1.4M` CU, idempotent YES/NO ATAs) |

---

## What Is Real, With On-Chain Receipts

| Claim / Capability | Verified Evidence & Solana Identifiers |
| --- | --- |
| **Target Program (`pm-AMM`)** | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (shared program ID across Devnet & Mainnet) |
| **Walkthrough Videos (`v2.1-demo`)** | [Pitch Tour MP4 (`33.7s`, 720p H.264)](https://github.com/pie527645-cloud/solscope-pm-amm/releases/download/v2.1-demo/solscope_pitch_tour.mp4) · [Technical Walkthrough MP4 (`34.7s`, 720p H.264)](https://github.com/pie527645-cloud/solscope-pm-amm/releases/download/v2.1-demo/solscope_tech_tour.mp4) · [Release `v2.1-demo`](https://github.com/pie527645-cloud/solscope-pm-amm/releases/tag/v2.1-demo) |
| **Devnet mUSDC Mint & Faucet Receipts** | Mint [`3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ`](https://solscan.io/token/3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ?cluster=devnet) · Verified faucet txs [`2e5TQdZj...sxTdf`](https://solscan.io/tx/2e5TQdZjLi3QYDqv4kQjLvJ6MHmFM2KMXAp6YNB5XFnGy1LVE1NxqdtcecFyZwqEByLUXgdA4gvbtp5sBNEsxTdf?cluster=devnet) & [`2TZdFkrf...Ko25ue`](https://solscan.io/tx/2TZdFkrfhL3avNJpqa5srSGNb2ptpuHtBrXsvK5zLZo17jpcvbm953dUqQb2gb2rc786md15N5YeWmjxUcKo25ue?cluster=devnet) (`1,000` mUSDC minted each) |
| **On-Chain Swap Compute Budget** | Measured live Devnet `Swap` tx `5wjL8k...dLj7C` consuming `579,762` CU (`566,438` in `Swap` alone); enforced `CU.HEAVY` (`1,400,000` CU) via `@pm-amm/sdk` `client.send.*` |
| **Solana-Native Perps, Spot & OHLC Telemetry** | Browser CORS (`200 OK`) reads from Phoenix Perps (`perp-api.phoenix.trade/v1/markets/stats/latest`), Jupiter Perps (`perps-api.jup.ag/v1/pool-info` + `/market-stats`), Jupiter Price v3 (`api.jup.ag/price/v3`), and Kraken Public OHLC (`api.kraken.com/0/public/OHLC`, 720h `SOLUSD`/`XXBTZUSD`/`XETHZUSD`), with Pacifica & CoinGecko fallbacks |
| **Mainnet Pools & Bit-Exact Verification** | Chunked `Anchor fetchMultiple` (`10` PDAs/batch) over all `25` active Mainnet pools (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`); bit-exact (`0–2` micro-unit) swap parity verified via [`scripts/verify_mainnet_parity.mjs`](scripts/verify_mainnet_parity.mjs) against live Mainnet txs [`4rNoChb1...1JcKa`](https://solscan.io/tx/4rNoChb1wuYJ3hQu9jiMvR9tuPhBwxUq7T4Bu3SjpbMhRRxj8nQ1JENVdYJKdNGtsmMuZngv1R4sqj7rhF71JcKa) (`yesToUsdc`: `960,398` USDC on-chain vs `960,398` quoted, `0u` diff, fee `19,599`, `503,458` CU), [`2qPtGQpQ...BRpkA`](https://solscan.io/tx/2qPtGQpQjLx1R2zNLx83Rr6gtw9tNMFJE4XFiCdPZdjHtBvVgcWLEP4MtcDeYsWGgnvPCRu76cUPRNAAxQqBRpkA) (`usdcToYes`: `1,942,098` vs `1,942,098` quoted, `0u` diff, fee `20,000`, `596,411` CU), & [`5hZv4jga...Z1mH`](https://solscan.io/tx/5hZv4jgaWGD9PKnbt1kvwjz31Ydnkvd9tsXKD4iV7TpsxkDUTqL4GSt7JX1TG5EhCMYKa1ETPUavA67UzJnbZ1mH) (`usdcToYes`: `1,942,130` vs `1,942,128` quoted, `2u` diff, `614,895` CU), plus `3LLtqwLp` (`449,205` CU) and `4BtwE7ek` (`48,760` CU) |
| **Multi-Strike Coherence & Empirical Backtests** | Closed-form Gaussian `optimizeLadderDutchBook` (`MONOTONE_PAIR` / `LADDER_MULTI` / `1+(N-1)*2%` partition solver); `95,040`-eval `M7` Student-t8 + Garman-Klass vol calibration (`-51.6 bps` Log Loss, `+$785k` H2H EV vs `M0`), `4h` pin-freeze delta-hedge (`-65.2%` `24h` MaxDD on `M7_vs_M0`), and empirical LP 2%-fee turnover breakeven (`2.78x` @ 7d, `6.21x` @ 72h, `17.90x` @ 24h) |
| **On-Chain Status & Hackathon Scope** | **Pre-launch hackathon release (Dec 1–8, 2026)** built fresh for this hackathon (`pmAmmEngine.ts`, `perpFairValue.ts`, `coherenceOptimizer.ts`, static `docs/` UI, Node 22 CLI, `15/15` tests) on top of upstream MIT `@pm-amm/sdk` (`GV1FM...N16y`), `@anchor-lang/core`, `@solana/web3.js`, and public Phoenix/Jupiter/Kraken endpoints; measured Devnet `Swap` (`579,762` CU) + `2,000` mUSDC faucet receipts, `0` external user campaign yet |

---

## Truth Boundary (What Works Live vs. Fallback)

- **Devnet Trading & Pool Creation:** Real Solana Devnet transactions via zero-popup `localStorage` burner (`@pm-amm/sdk` `send.swap`, `send.depositLiquidity`, `send.redeemPair`, `send.withdrawLiquidity`, `send.claimWinnings`, `send.createMarket`), `Connect Phantom`, `Connect Solflare`, or the `Solflare Mobile` browse deep link (`https://solflare.com/ul/v1/browse/...`). *Note:* `pm-amm-devnet.vercel.app/api/faucet` mints `1,000` mUSDC permissionlessly (`solSkipped: "reserve"` when its SOL reserve is empty), and public `api.devnet.solana.com` `requestAirdrop` currently returns HTTP `410`; a burner needs Devnet SOL (`faucet.solana.com`) to pay transaction fees.
- **Mainnet Cluster:** Read-only pool valuation, Anchor `I80F48` (`2^48` fractional scale) reserve accrual, and Perp-edge scanning (plus optional user-signed execution when Phantom or Solflare is connected).
- **Perps Fair-Value Feeds:** Live Solana-native Phoenix Perps (`perp-api.phoenix.trade`), Jupiter Perps utilization & borrow drag, Jupiter Price v3 DEX pool liquidity, and US-legal Kraken Public OHLC (`720h` 1h candles for 7d/30d Close+Garman-Klass vol) stream directly in the browser with zero API keys (falling back cleanly to Pacifica -> CoinGecko -> snapshot).
- **Hedging & Stress Backtest:** Computes optimal swap budget, Jupiter Perps hedge open fee (`0.06%`) + hourly borrow drag, and a capped `0.35x` delta-hedged LP stress test across `[-25%, +25%]` spot shocks without auto-routing mainnet collateral.

---

## Architecture

```mermaid
flowchart LR
  P["Phoenix Perps + Kraken 720h OHLC"] --> PF["perpFairValue.ts\nM7 Student-t8 + 7d/30d GK Vol, Delta Hedge"]
  J["Jupiter Perps Pool Info + Price v3"] --> PF
  RPC["Solana RPC (Devnet / Mainnet)\nGV1FM...N16y Chunked fetchMultiple"] --> PM["pmAmmEngine.ts\nI80F48 Accrual L_eff = L0*sqrt(T-t)"]
  PF --> OPT["Golden-Section EV Optimizer\n(2% pm-AMM fee + Jupiter hedge cost)"]
  PM --> OPT
  OPT --> UI["Static GitHub Pages Terminal\n(Burner / Phantom / Solflare + LVR/LMSR + LP Stress + CLI)"]
```

## Why `pm-AMM` Beats CPMM, LMSR, Order Books, and Parimutuel for Perp Strikes

| Mechanism | Liquidity Near Tails (`P -> 0 / 1`) | Arbitrage Bleed (`LVR`) | Expiry Decay & Exit Handling |
| --- | --- | --- | --- |
| **CPMM (`x*y=k`)** | Capital spread flat -> thin mid-range | Explodes at tails (`1 / P(1-P)`) | None (manual LP pull) |
| **LMSR** | Bounded loss `b*ln(2)` -> shallow depth | Rises sharply at tails (`1 / (P(1-P) H_2(P))`) | None |
| **Order Book** | Requires active MM quoting 24/7 | Adverse selection on news spikes | Cancel/replace latency |
| **Parimutuel** | Pool-odds locked; no live fair quote | Pool dilution near close | **Locked until resolution** — blocks instant exit or live Jupiter Perps delta-hedging |
| **Paradigm `pm-AMM`** | Gaussian `L_eff * phi(Phi^-1(P))` concentrated around 50% | **Uniform daily LVR** across all prices | Automatic `L_eff = L_0 * sqrt(T - t)` accrual + continuous exit & Perp hedge |

> **Why Now & Standalone Potential:** With Solana Perp volume streaming live from Phoenix and Jupiter alongside live `pm-AMM` pools (`GV1FM...N16y`), SolScope unlocks continuous binary event trading without `SlippageExceeded (6007)`. Post-hackathon standalone path: automated permissionless strike-ladder launches paired with Jupiter Perps delta-hedged LP vaults.

## Quickstart & Tests

```bash
npm install
npm test                    # 15 deterministic Gaussian, Student-t8, I80F48, swap, Dutch-book & LP stress tests
npm run build:web           # bundles src/web/app.ts -> docs/assets/app.js
npm run cli -- arb --asset SOL --strike 62 --hours 48 --amm-price 0.38 --liquidity 250
npm run cli -- onchain --cluster mainnet
npm run cli -- coherence --prices 0.51,0.35,0.24
npm run cli -- lvr --pool 1000 --hours 48
npm run cli -- telemetry
npm run cli -- backtest --asset SOL --strike 62 --pool 1000 --hours 48 --elapsed 0.5
node scripts/verify_mainnet_parity.mjs --live   # offline replay + live Solana Mainnet RPC parity check
python scripts/repro_m7_and_lvr.py --live-kraken # zero-dep Student-t8, LVR breakevens, synthetic EV & live Kraken vol
```

See [`docs/seeded-markets.json`](docs/seeded-markets.json) for all `25` active Mainnet pools (`8` Perp-strike + `17` event pools, `>= 184h` remaining) and top `30` active Devnet crypto-strike pools (`55` total, `0` empty/expired pools, `>= 64h` remaining, `5` `>=2`-leg crypto strike ladders: `4` Devnet + `1` Mainnet `SOL >` ladder) on `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, and [`docs/llms.txt`](docs/llms.txt) for concise verification & CLI indexing.

## License

MIT
