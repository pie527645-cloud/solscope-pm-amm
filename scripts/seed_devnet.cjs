/**
 * Seeds 3 Perp-linked strike prediction markets on Solana Devnet via @pm-amm/sdk
 * using disposable ephemeral devnet wallets (stored outside git) and writes public
 * Market PDAs + Solscan tx signatures into docs/seeded-markets.json.
 */

const fs = require("node:fs");
const path = require("node:path");
const { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");

const DEVNET_RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const MUSDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";

async function fundWallet(conn, pubkey, role) {
  const payload = role ? { wallet: pubkey.toBase58(), role } : { wallet: pubkey.toBase58() };
  const res = await fetch(FAUCET_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`Faucet error ${res.status}: ${JSON.stringify(body)}`);
  await conn.confirmTransaction(body.signature, "confirmed");
  return body;
}

async function ensureDevnetSol(conn, pubkey, minSol = 0.2) {
  const bal = await conn.getBalance(pubkey);
  if (bal >= minSol * LAMPORTS_PER_SOL) return bal;
  try {
    const sig = await conn.requestAirdrop(pubkey, LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
    return await conn.getBalance(pubkey);
  } catch (e) {
    console.log("Devnet SOL airdrop unavailable:", e.message.split("\n")[0]);
    return bal;
  }
}

function decodeName(arr) {
  return Buffer.from(arr).toString("utf8").replace(/\0+$/, "").trim();
}

async function discoverLiveMarkets(devConn, devClient) {
  const entries = [];
  const sigs = await devConn.getSignaturesForAddress(PROGRAM_ID, { limit: 10 });
  const txs = await devConn.getTransactions(
    sigs.slice(0, 8).map((s) => s.signature),
    { maxSupportedTransactionVersion: 0 },
  );
  const keys = new Set();
  for (const tx of txs) {
    if (!tx) continue;
    for (const k of tx.transaction.message.staticAccountKeys || []) keys.add(k.toBase58());
  }
  const keyArr = Array.from(keys);
  const infos = await devConn.getMultipleAccountsInfo(keyArr.map((k) => new PublicKey(k)));
  const extraDevPdas = [
    "5rLRmseuxS1Y8KcDBbJR77ogjJhLWin9C7i36xye2Giy",
    "9TfqREiCKvsHtzSDsDrKQAk3Ls5ANiGSs3HBFRqMp1Yx",
    "BeXu9LQMbwc7SrVfAJNZzdGsfRD3WeSzs6v4nVD5NhwE",
    "2VF49TKN1mcPp9DzXUN39pak5VHDfsf9Su7fPEG8dM4m",
    "99CtkFKEHw7M3ak7qxHmaTUqQH6qx5A93oiZKNypqhpp",
    "7ooumBiiRkG8A7yNmTp8khuT4Hndr5TBNXXMPAa8yN7y",
    "fZSeB79tvxpBiekiWeUBtNhZrtRYfZBHjEW2wsjX57C",
    "8625pJz779mLxmVjtgLvKPyhh4RbwjJv4QF1t3hzXuWc",
  ];
  const devPdaSet = new Set(
    keyArr.filter((_, i) => infos[i] && infos[i].owner.equals(PROGRAM_ID) && infos[i].data.length === 443),
  );
  for (const p of extraDevPdas) devPdaSet.add(p);
  const devPdas = Array.from(devPdaSet);
  const devAccounts = devPdas.length
    ? await devClient.program.account.market.fetchMultiple(devPdas.map((p) => new PublicKey(p)))
    : [];
  const nowSecs = Math.floor(Date.now() / 1000);
  devAccounts.forEach((acc, i) => {
    if (!acc || acc.resolved || acc.endTs.toNumber() <= nowSecs) return;
    if (acc.lZero.isZero() || acc.reserveYes.isZero() || acc.reserveNo.isZero()) return;
    const name = decodeName(acc.name);
    if (!/\b(SOL|BTC|ETH)\b/i.test(name)) return;
    entries.push({ marketId: acc.marketId.toNumber(), pda: devPdas[i], name, cluster: "devnet", source: "onchain-devnet" });
  });

  const mainConn = new Connection("https://api.mainnet-beta.solana.com", "confirmed");
  const mainClient = PmAmmClient.fromProvider(
    new AnchorProvider(mainConn, new Wallet(Keypair.generate()), { commitment: "confirmed" }),
    PROGRAM_ID,
    new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  );
  const mainAll = await mainClient.program.account.market.all([{ dataSize: 443 }]);
  const mainActive = mainAll
    .filter((x) => {
      const a = x.account;
      return !a.resolved && a.endTs.toNumber() > nowSecs && !a.lZero.isZero() && !a.reserveYes.isZero() && !a.reserveNo.isZero();
    })
    .sort((a, b) => {
      const aCrypto = /\b(SOL|BTC|ETH)\b/i.test(decodeName(a.account.name)) ? 1 : 0;
      const bCrypto = /\b(SOL|BTC|ETH)\b/i.test(decodeName(b.account.name)) ? 1 : 0;
      if (aCrypto !== bCrypto) return bCrypto - aCrypto;
      return a.account.endTs.toNumber() - b.account.endTs.toNumber();
    });
  for (const x of mainActive.slice(0, 20)) {
    entries.push({
      marketId: x.account.marketId.toNumber(),
      pda: x.publicKey.toBase58(),
      name: decodeName(x.account.name),
      cluster: "mainnet",
      source: "onchain-mainnet",
    });
  }
  return entries;
}

async function main() {
  const conn = new Connection(DEVNET_RPC, "confirmed");
  const scratchDir = path.resolve("..", ".devnet_scratch");
  fs.mkdirSync(scratchDir, { recursive: true });

  const builderPath = path.join(scratchDir, "builder.json");
  const traderPath = path.join(scratchDir, "trader.json");
  const builderKp = fs.existsSync(builderPath)
    ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(builderPath, "utf8"))))
    : Keypair.generate();
  const traderKp = fs.existsSync(traderPath)
    ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(traderPath, "utf8"))))
    : Keypair.generate();

  fs.writeFileSync(builderPath, JSON.stringify(Array.from(builderKp.secretKey)));
  fs.writeFileSync(traderPath, JSON.stringify(Array.from(traderKp.secretKey)));

  console.log("Builder devnet pubkey:", builderKp.publicKey.toBase58());
  console.log("Trader devnet pubkey:", traderKp.publicKey.toBase58());

  const bBal = await conn.getBalance(builderKp.publicKey);
  if (bBal < 50_000_000) {
    try {
      console.log("Funding builder mUSDC via pm-AMM faucet...");
      const f1 = await fundWallet(conn, builderKp.publicKey, undefined);
      console.log("Builder mUSDC funded:", f1.signature, "sol=", f1.sol, "mUSDC=", f1.amount);
    } catch (e) {
      console.log("Builder faucet note:", e.message);
    }
    const solBal = await ensureDevnetSol(conn, builderKp.publicKey, 0.25);
    console.log("Builder SOL lamports:", solBal);
  }
  const tBal = await conn.getBalance(traderKp.publicKey);
  if (tBal < 10_000_000) {
    try {
      console.log("Funding trader mUSDC via pm-AMM faucet...");
      const f2 = await fundWallet(conn, traderKp.publicKey, "player");
      console.log("Trader mUSDC funded:", f2.signature, "sol=", f2.sol, "mUSDC=", f2.amount);
    } catch (e) {
      console.log("Trader faucet note:", e.message);
    }
    const solBal2 = await ensureDevnetSol(conn, traderKp.publicKey, 0.1);
    console.log("Trader SOL lamports:", solBal2);
  }

  const builderClient = PmAmmClient.fromProvider(
    new AnchorProvider(conn, new Wallet(builderKp), { commitment: "confirmed" }),
    PROGRAM_ID,
    MUSDC_MINT,
  );
  const traderClient = PmAmmClient.fromProvider(
    new AnchorProvider(conn, new Wallet(traderKp), { commitment: "confirmed" }),
    PROGRAM_ID,
    MUSDC_MINT,
  );

  const bSol = await conn.getBalance(builderKp.publicKey);
  const tSol = await conn.getBalance(traderKp.publicKey);
  const seeded = [];

  if (bSol >= 150_000_000 && tSol >= 50_000_000) {
    const specs = [
      { name: "SOL > $62 by Dec 15 (Perp Strike)", durationSecs: 7 * 86_400, initialPriceBps: 3800, depositUsdc: 40, swapDir: "usdcToYes", swapRaw: 8_000_000 },
      { name: "BTC > $48,000 by Dec 15 (Perp Strike)", durationSecs: 7 * 86_400, initialPriceBps: 4400, depositUsdc: 40, swapDir: "usdcToNo", swapRaw: 6_000_000 },
      { name: "ETH > $1,500 by Dec 15 (Perp Strike)", durationSecs: 7 * 86_400, initialPriceBps: 3500, depositUsdc: 40, swapDir: "usdcToYes", swapRaw: 5_000_000 },
    ];
    for (const s of specs) {
      console.log("Creating devnet market:", s.name);
      const created = await builderClient.send.createMarket({
        name: s.name,
        durationSecs: s.durationSecs,
        initialPriceBps: s.initialPriceBps,
        depositUsdc: s.depositUsdc,
      });
      console.log("  Created:", created.marketId, created.marketPda, "tx=", created.signature);

      const swapSig = await traderClient.send.swap(new PublicKey(created.marketPda), s.swapDir, s.swapRaw, 1);
      console.log("  Trader swap tx=", swapSig);

      const lpSig = await traderClient.send.depositLiquidity(new PublicKey(created.marketPda), 10);
      console.log("  Trader LP deposit tx=", lpSig);

      seeded.push({
        marketId: created.marketId,
        pda: created.marketPda,
        name: s.name,
        cluster: "devnet",
        source: "seeded-by-builder",
        txSig: created.signature,
        swapTx: swapSig,
        lpTx: lpSig,
      });
    }
  } else {
    console.log("Skipping createMarket (devnet SOL < 0.15; builder=", bSol, "trader=", tSol, "); indexing live on-chain Devnet & Mainnet markets...");
  }

  const discovered = await discoverLiveMarkets(conn, builderClient);
  const existingPdas = new Set(seeded.map((x) => x.pda));
  for (const item of discovered) {
    if (!existingPdas.has(item.pda)) seeded.push(item);
  }

  fs.writeFileSync(path.resolve("docs/seeded-markets.json"), JSON.stringify(seeded, null, 2) + "\n", "utf8");
  console.log("Wrote docs/seeded-markets.json with", seeded.length, "live on-chain markets.");
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
