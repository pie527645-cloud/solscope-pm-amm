# SolScope — Solana Perps × pm-AMM Fair-Value & Execution Studio

**Built for the Solana Foundation Perps & Prediction Markets Hackathon & the PREDICT `pm-AMM` Track**

SolScope bridges **Solana Perpetual Futures telemetry** and **Paradigm's `pm-AMM` prediction markets** (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`) into one unified quant terminal, TypeScript engine, CLI, and zero-popup Devnet execution web app.

## Why It Matters (The Problem)

1. **Stale Reserves Fail On-Chain (`SlippageExceeded 6007`):** Prediction market liquidity under `pm-AMM` decays as $L_{\text{eff}}(t) = L_0\sqrt{T - t}$. Quoting stored reserves from `lastAccrualTs` without rescaling to `now` overstates swap outputs by 15–80% on idle pools and causes user transactions to fail.
2. **Perp Skew vs Prediction Odds:** Crypto price binaries (`SOL > $62`, `BTC > $48k`, `ETH > $1.5k`) trade right alongside live perpetual markets, yet traders lack a unified engine translating live Perp Mark Price, Annualized Funding Drift, and 7-Day Realized Volatility into digital fair probability $\Phi(d_2)$, optimal fee-adjusted `pm-AMM` trade size, and Perp delta-hedge sizing.
3. **Why `pm-AMM` Beats CPMM & LMSR for Event Markets:** Unlike constant-product AMMs ($x \cdot y = k$) whose relative arbitrage bleed explodes near $P \to 0$ or $P \to 1$ and toward expiry, Paradigm's `pm-AMM` concentrates pool value $V(P) = L_{\text{eff}}\phi(\Phi^{-1}(P))$ around 50% and withdraws smoothly at tails, delivering **uniform daily LVR** across all prices.

## Architecture

- **`src/core/normalMath.ts`** — High-precision Gaussian PDF/CDF/inverse-CDF, Anchor Q64.64 (`I80F48`) BigInt converter, Black-Scholes digital call pricer $\Phi(d_2)$ + binary delta, and implied volatility bisection solver.
- **`src/core/pmAmmEngine.ts`** — Dynamic liquidity accrual rescaling (`accrueMarketState`), exact 6-direction swap quoting matching the on-chain 2% USDC-leg fee and $\pm 5.9$ $z$-clamp (`quoteSwapExact`), golden-section fee-aware arbitrage optimizer (`solveOptimalArb`), and `pm-AMM` vs CPMM/LMSR LVR curves (`compareAmmLvrCurves`).
- **`src/core/perpFairValue.ts`** — 7-day realized volatility from hourly Perp closes, annualized 8h funding drift, crypto strike question parser, Perp delta-hedge sizing, and multi-outcome `GroupMarket` coherence checker ($\sum p_i = 1$).
- **`src/feeds/perpFeed.ts`** — Live browser/Node telemetry fetcher for `SOL-PERP`, `BTC-PERP`, and `ETH-PERP` (Binance FAPI Mark/Index/Funding/OI/1h Klines + CoinGecko spot fallback + offline snapshot).
- **`src/solana/pmAmmHelpers.ts` & `src/solana/burner.ts`** — Integrated `@pm-amm/sdk` batched `fetchMultiple` reader (avoiding devnet `429` dumps) and zero-popup Devnet burner wallet auto-funded via `https://pm-amm-devnet.vercel.app/api/faucet`, plus optional Phantom wallet connection and Mainnet read-only pool explorer (`55+` live markets on `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`).
- **`src/web/` -> `docs/`** — Zero-backend static web terminal served via GitHub Pages.
- **`src/cli/solscope.ts`** — Node 22 CLI (`arb`, `lvr`, `coherence`, `telemetry`).

## Quickstart

```bash
npm install
npm test
npm run build:web
npm run cli -- arb --asset SOL --strike 62 --hours 48 --amm-price 0.38 --liquidity 250
npm run cli -- onchain --cluster mainnet
```

## Live Devnet & Mainnet Markets

See [`docs/seeded-markets.json`](docs/seeded-markets.json) for live indexed Solana Mainnet and Devnet Market PDAs on `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` (including active SOL, BTC, and ETH crypto-strike ladders). Run `node scripts/seed_devnet.cjs` to refresh the market index and, when a Devnet wallet holds test SOL for transaction fees (`https://faucet.solana.com`), create and trade fresh Perp-strike Devnet pools.

## License

MIT
