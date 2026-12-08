/**
 * Browser/bundled Solana pm-AMM market helpers matching on-chain program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y.
 * Rescales stored reserves to `now` before computing quotes so trades never trip SlippageExceeded (6007).
 */

import type { PublicKey } from "@solana/web3.js";
import type { MarketAccount, PmAmmClient, SwapDirection } from "@pm-amm/sdk";
import { accrueMarketState, quoteSwapExact, type AccruedMarketState, type SwapQuote } from "../core/pmAmmEngine.ts";

/** Decode on-chain byte-array market name to trimmed UTF-8 string. */
export function decodeMarketName(nameBytes: number[]): string {
  const end = nameBytes.indexOf(0);
  const slice = end === -1 ? nameBytes : nameBytes.slice(0, end);
  return new TextDecoder().decode(new Uint8Array(slice)).trim();
}

/** Convert SDK MarketAccount into AccruedMarketState rescaled to `nowSecs`. */
export function sdkMarketToAccruedState(
  address: string,
  m: MarketAccount,
  nowSecs = Math.floor(Date.now() / 1000),
): AccruedMarketState {
  return accrueMarketState(
    {
      address,
      marketId: m.marketId.toNumber(),
      name: decodeMarketName(m.name),
      startTs: m.startTs.toNumber(),
      endTs: m.endTs.toNumber(),
      lastAccrualTs: m.lastAccrualTs.toNumber(),
      lZeroRaw: BigInt(m.lZero.toString()),
      reserveYesRaw: BigInt(m.reserveYes.toString()),
      reserveNoRaw: BigInt(m.reserveNo.toString()),
      totalLpSharesRaw: BigInt(m.totalLpShares.toString()),
      resolved: m.resolved,
      winningSide: (m.winningSide as 0 | 1 | 2) ?? 0,
      initialPriceBps: m.initialPriceBps,
    },
    nowSecs,
  );
}

/** Quote exact pm-AMM swap for an on-chain MarketAccount at `nowSecs`. */
export function quoteSdkMarketSwap(
  address: string,
  m: MarketAccount,
  direction: SwapDirection,
  amountInRaw: number,
  slippageBps = 100,
  nowSecs = Math.floor(Date.now() / 1000),
): SwapQuote {
  const accrued = sdkMarketToAccruedState(address, m, nowSecs);
  return quoteSwapExact(accrued, direction, amountInRaw, slippageBps);
}

/** Batch-fetch multiple markets in chunked RPC calls using Anchor fetchMultiple (respecting 10-account free RPC limits). */
export async function fetchMarketsBatched(
  client: PmAmmClient,
  pdas: PublicKey[],
  chunkSize = 10,
): Promise<Array<{ pubkey: string; account: MarketAccount }>> {
  if (pdas.length === 0) return [];
  const ns = client.program.account as unknown as {
    market: { fetchMultiple(addresses: PublicKey[]): Promise<(MarketAccount | null)[]> };
  };
  const out: Array<{ pubkey: string; account: MarketAccount }> = [];
  for (let start = 0; start < pdas.length; start += chunkSize) {
    const chunk = pdas.slice(start, start + chunkSize);
    const accounts = await ns.market.fetchMultiple(chunk);
    for (let i = 0; i < chunk.length; i++) {
      const pk = chunk[i];
      const acc = accounts[i];
      if (pk && acc) {
        out.push({ pubkey: pk.toBase58(), account: acc });
      }
    }
  }
  return out;
}
