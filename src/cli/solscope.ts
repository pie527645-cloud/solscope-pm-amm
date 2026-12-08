/**
 * SolScope CLI: inspect live Perps x pm-AMM fair values, optimal swap/hedge plans,
 * LVR benchmarks, and multi-outcome group coherence directly from Node 22.
 */

import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { buildSyntheticMarket, compareAmmLvrCurves, runLpHedgeStressBacktest } from "../core/pmAmmEngine.ts";
import { optimizePartitionDutchBook } from "../core/coherenceOptimizer.ts";
import {
  analyzeMarketWithPerp,
  checkGroupCoherence,
  computeJupiterHedgeCost,
  parseCryptoStrikeQuestion,
  selectHorizonAnnualVol,
  type CryptoAsset,
} from "../core/perpFairValue.ts";
import { fetchAllPerpTelemetry } from "../feeds/perpFeed.ts";
import { sdkMarketToAccruedState } from "../solana/pmAmmHelpers.ts";

function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const cur = args[i];
    if (cur && cur.startsWith("--")) {
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        out[cur.slice(2)] = next;
        i++;
      } else {
        out[cur.slice(2)] = "true";
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const [cmd = "arb", ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);

  if (cmd === "arb") {
    const asset = ((flags.asset || "SOL").toUpperCase() as CryptoAsset);
    const strike = Number(flags.strike || "62");
    const hours = Number(flags.hours || "48");
    const ammPrice = Number(flags["amm-price"] || "0.38");
    const liquidity = Number(flags.liquidity || "250");
    const telemetries = await fetchAllPerpTelemetry();
    const nowSecs = Math.floor(Date.now() / 1000);
    const market = buildSyntheticMarket({
      address: "synthetic-market",
      marketId: 1,
      name: `Will ${asset} > $${strike} within ${hours}h?`,
      depositUsdc: liquidity,
      initialProbYes: ammPrice,
      nowSecs,
      durationSecs: Math.max(300, Math.round(hours * 3600)),
    });
    const signal = analyzeMarketWithPerp(market, telemetries);
    console.log(JSON.stringify({
      asset,
      perpMark: signal.perp?.markPrice,
      fundingAprPct: signal.perp?.fundingAprPct,
      realizedVol7dPct: signal.perp ? Number((signal.perp.realizedVol7d * 100).toFixed(2)) : null,
      ammPriceYes: Number(market.priceYes.toFixed(4)),
      perpFairProbYes: Number(signal.fairProbYes.toFixed(4)),
      impliedVolPct: signal.impliedVol !== null ? Number((signal.impliedVol * 100).toFixed(2)) : null,
      arbPlan: signal.arbPlan,
      jupiterHedgeCost: computeJupiterHedgeCost(signal.arbPlan, signal.perp, hours),
    }, null, 2));
    return;
  }

  if (cmd === "backtest") {
    const asset = ((flags.asset || "SOL").toUpperCase() as CryptoAsset);
    const strike = Number(flags.strike || "62");
    const pool = Number(flags.pool || "1000");
    const hours = Number(flags.hours || "48");
    const elapsedFrac = Number(flags.elapsed || "0.5");
    const comp = flags.comp === "below" ? "below" : "above";
    const telemetries = await fetchAllPerpTelemetry();
    const perp = telemetries[asset];
    const report = runLpHedgeStressBacktest({
      poolUsdc: pool,
      markPrice: perp.markPrice,
      strike,
      comparator: comp,
      horizonHours: hours,
      volatility: selectHorizonAnnualVol(perp, hours),
      fundingAprPct: 0,
      elapsedFrac,
    });
    console.log(JSON.stringify({ asset, markPrice: perp.markPrice, jupPerps: perp.jupPerps, report }, null, 2));
    return;
  }

  if (cmd === "lvr") {
    const pool = Number(flags.pool || "1000");
    const hours = Number(flags.hours || "48");
    console.log(JSON.stringify(compareAmmLvrCurves(pool, hours), null, 2));
    return;
  }

  if (cmd === "coherence") {
    const prices = (flags.prices || "0.48,0.34,0.22")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    const nowSecs = Math.floor(Date.now() / 1000);
    const synth = prices.map((p, idx) =>
      buildSyntheticMarket({
        address: `leg-${idx + 1}`,
        marketId: idx + 1,
        name: `Outcome #${idx + 1}`,
        depositUsdc: 500,
        initialProbYes: Math.min(0.99, Math.max(0.01, p)),
        nowSecs,
        durationSecs: 86_400,
      }),
    );
    console.log(JSON.stringify({
      coherence: checkGroupCoherence(prices),
      dutchBook: optimizePartitionDutchBook(synth),
    }, null, 2));
    return;
  }

  if (cmd === "telemetry") {
    const telemetries = await fetchAllPerpTelemetry();
    console.log(JSON.stringify(telemetries, null, 2));
    return;
  }

  if (cmd === "onchain") {
    const cluster = flags.cluster === "devnet" ? "devnet" : "mainnet";
    const limit = Math.max(1, Number(flags.limit || "12"));
    const req = createRequire(import.meta.url);
    const { Connection, Keypair, PublicKey } = req("@solana/web3.js");
    const { AnchorProvider, Wallet } = req("@anchor-lang/core");
    const { PmAmmClient } = req("@pm-amm/sdk");
    const rpc = cluster === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com";
    const programId = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
    const mint = new PublicKey(
      cluster === "devnet"
        ? "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"
        : "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    );
    const conn = new Connection(rpc, "confirmed");
    const client = PmAmmClient.fromProvider(new AnchorProvider(conn, new Wallet(Keypair.generate()), {}), programId, mint);
    const telemetries = await fetchAllPerpTelemetry();
    const nowSecs = Math.floor(Date.now() / 1000);
    let raw: Array<{ publicKey: { toBase58(): string }; account: Parameters<typeof sdkMarketToAccruedState>[1] }> = [];
    if (cluster === "mainnet") {
      raw = await client.fetchAllMarkets(443);
    } else {
      const seededPath = path.resolve("docs/seeded-markets.json");
      const seeded = fs.existsSync(seededPath) ? (JSON.parse(fs.readFileSync(seededPath, "utf8")) as Array<{ pda: string; cluster: string }>) : [];
      const pdas = seeded.filter((s) => s.cluster === "devnet").map((s) => new PublicKey(s.pda));
      const accounts = pdas.length ? await client.program.account.market.fetchMultiple(pdas) : [];
      raw = pdas.flatMap((pk: { toBase58(): string }, i: number) => (accounts[i] ? [{ publicKey: pk, account: accounts[i] }] : []));
    }
    const active = raw
      .filter((x: { account: { resolved: boolean; endTs: { toNumber(): number } } }) => !x.account.resolved && x.account.endTs.toNumber() > nowSecs)
      .map((x: { publicKey: { toBase58(): string }; account: Parameters<typeof sdkMarketToAccruedState>[1] }) =>
        sdkMarketToAccruedState(x.publicKey.toBase58(), x.account, nowSecs),
      )
      .filter((m: ReturnType<typeof sdkMarketToAccruedState>) => parseCryptoStrikeQuestion(m.name) !== null)
      .slice(0, limit)
      .map((m: ReturnType<typeof sdkMarketToAccruedState>) => analyzeMarketWithPerp(m, telemetries));
    console.log(JSON.stringify({ cluster, count: active.length, signals: active }, null, 2));
    return;
  }

  console.error(`Unknown command: ${cmd}. Use: arb | lvr | coherence | telemetry | onchain | backtest`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
