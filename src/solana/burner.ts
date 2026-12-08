/**
 * Devnet burner wallet & cluster constants for zero-popup browser demo execution.
 * Mainnet cluster stays strictly read-only unless connected via a user wallet extension.
 */

import { AnchorProvider } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";

export const SOLANA_CLUSTERS = {
  devnet: {
    rpc: "https://api.devnet.solana.com",
    programId: new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
    usdcMint: new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),
    faucetUrl: "https://pm-amm-devnet.vercel.app/api/faucet",
  },
  mainnet: {
    rpc: "https://solana-rpc.publicnode.com",
    fallbackRpc: "https://solana.publicnode.com",
    programId: new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
    usdcMint: new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"),
  },
} as const;

const BURNER_STORAGE_KEY = "solscope-pm-amm-devnet-burner-v1";

export interface WalletBalances {
  sol: number;
  usdc: number;
}

export type FundOutcome =
  | { funded: true; signature: string; usdc: number; sol: number }
  | { funded: false; reason: string; retryAfterSecs?: number };

export function loadOrCreateDevnetBurner(): Keypair {
  const saved = globalThis.localStorage?.getItem(BURNER_STORAGE_KEY);
  if (saved) {
    try {
      return Keypair.fromSecretKey(bs58.decode(saved));
    } catch {
      // Regenerate corrupted burner entry.
    }
  }
  const kp = Keypair.generate();
  globalThis.localStorage?.setItem(BURNER_STORAGE_KEY, bs58.encode(kp.secretKey));
  return kp;
}

export function resetDevnetBurner(): Keypair {
  const kp = Keypair.generate();
  globalThis.localStorage?.setItem(BURNER_STORAGE_KEY, bs58.encode(kp.secretKey));
  return kp;
}

export interface ExternalSolanaWallet {
  publicKey: PublicKey;
  signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T>;
  signAllTransactions?<T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]>;
}

export async function getClusterBalances(
  connection: Connection,
  owner: PublicKey,
  cluster: "devnet" | "mainnet" = "devnet",
): Promise<WalletBalances> {
  const ata = getAssociatedTokenAddressSync(SOLANA_CLUSTERS[cluster].usdcMint, owner);
  const [lamports, usdc] = await Promise.all([
    connection.getBalance(owner).catch(() => 0),
    // Use getAccountInfo instead of getTokenAccountBalance because public Mainnet RPCs often reject indexed token queries with 403.
    connection
      .getAccountInfo(ata)
      .then((info) => {
        if (!info || info.data.length < 72) return 0;
        const view = new DataView(info.data.buffer, info.data.byteOffset, info.data.byteLength);
        return Number(view.getBigUint64(64, true)) / 1e6;
      })
      .catch(() => 0),
  ]);
  return { sol: lamports / LAMPORTS_PER_SOL, usdc };
}

export async function getDevnetBalances(connection: Connection, owner: PublicKey): Promise<WalletBalances> {
  return getClusterBalances(connection, owner, "devnet");
}

export async function fundDevnetBurner(connection: Connection, owner: PublicKey): Promise<FundOutcome> {
  try {
    const res = await fetch(SOLANA_CLUSTERS.devnet.faucetUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58(), role: "player" }),
    });
    const body = (await res.json()) as { signature?: string; amount?: number; sol?: number; error?: string };
    if (!res.ok || !body.signature) {
      const retry = Number(res.headers.get("Retry-After")) || undefined;
      return { funded: false, reason: body.error ?? `Faucet HTTP ${res.status}`, retryAfterSecs: retry };
    }
    await connection.confirmTransaction(body.signature, "confirmed");
    let sol = body.sol ?? 0;
    if (sol <= 0) {
      try {
        const bal = await connection.getBalance(owner);
        if (bal < 0.01 * LAMPORTS_PER_SOL) {
          const dropSig = await connection.requestAirdrop(owner, 0.2 * LAMPORTS_PER_SOL);
          await connection.confirmTransaction(dropSig, "confirmed");
          sol = 0.2;
        }
      } catch {
        // Ignore rate-limited public airdrop; caller can check SOL balance.
      }
    }
    return { funded: true, signature: body.signature, usdc: body.amount ?? 1000, sol };
  } catch (e) {
    return { funded: false, reason: e instanceof Error ? e.message : String(e) };
  }
}

export function createWalletPmAmmClient(
  connection: Connection,
  extWallet: ExternalSolanaWallet,
  cluster: "devnet" | "mainnet" = "devnet",
): PmAmmClient {
  const wallet = {
    publicKey: extWallet.publicKey,
    signTransaction: <T extends Transaction | VersionedTransaction>(tx: T) => extWallet.signTransaction(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => {
      if (extWallet.signAllTransactions) return extWallet.signAllTransactions(txs);
      const signed: T[] = [];
      for (const tx of txs) signed.push(await extWallet.signTransaction(tx));
      return signed;
    },
  };
  const provider = new AnchorProvider(connection, wallet as AnchorProvider["wallet"], { commitment: "confirmed" });
  const cfg = SOLANA_CLUSTERS[cluster];
  return PmAmmClient.fromProvider(provider, cfg.programId, cfg.usdcMint);
}

export function createBurnerPmAmmClient(connection: Connection, kp: Keypair): PmAmmClient {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  const wallet = {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
  const provider = new AnchorProvider(connection, wallet, { commitment: "confirmed" });
  return PmAmmClient.fromProvider(provider, SOLANA_CLUSTERS.devnet.programId, SOLANA_CLUSTERS.devnet.usdcMint);
}
