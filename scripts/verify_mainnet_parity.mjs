// MIT License — SolScope Mainnet pm-AMM On-Chain Parity Verifier
// Usage:
//   node verify_mainnet_parity.mjs            # deterministic offline curve replay (<0.1s)
//   node verify_mainnet_parity.mjs --live     # also verify token deltas against Solana Mainnet RPC
import assert from 'node:assert/strict';

const RPC_URL = 'https://solana-rpc.publicnode.com';
const SWAP_FEE_BPS = 200;
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

const phi = (z) => Math.exp((-z * z) / 2) * INV_SQRT_2PI;

function capitalPhi(z) {
  if (z < -8) return 0;
  if (z > 8) return 1;
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + p * x);
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

const baseCurve = (u) => u * capitalPhi(u) + phi(u);

function solveU(fn, target, increasing) {
  const mag = Math.max(40, Math.abs(target) + 16);
  let lo = -mag;
  let hi = mag;
  for (let i = 0; i < 160; i++) {
    const mid = 0.5 * (lo + hi);
    if (increasing ? fn(mid) < target : fn(mid) > target) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

const xFromY = (y, L) => (y / L > 10 ? 0 : Math.max(0, y - L * solveU(baseCurve, y / L, true)));

function quoteAndAdvance(state, direction, amountInRaw, blockTime) {
  const scale = Math.sqrt((state.endTs - blockTime) / (state.endTs - state.lastTs));
  const L = state.lEff * scale;
  const x = state.x * scale;
  const y = state.y * scale;
  const usdcIn = direction === 'usdcToYes';
  const usdcOut = direction === 'yesToUsdc';
  const feeIn = usdcIn ? Math.floor((amountInRaw * SWAP_FEE_BPS) / 10_000) : 0;
  const dIn = amountInRaw - feeIn;

  let grossOut = 0;
  let nextX = x;
  let nextY = y;
  if (direction === 'usdcToYes') {
    nextY = y + dIn;
    nextX = xFromY(nextY, L);
    grossOut = dIn + (x - nextX);
  } else {
    const z = (y - x - dIn) / L;
    nextY = z <= -10 ? 0 : z >= 10 ? L * z : L * baseCurve(z);
    grossOut = Math.max(0, y - nextY);
    nextX = Math.max(0, x + dIn - grossOut);
  }
  const flooredGross = Math.max(Math.floor(grossOut), 0);
  const feeOut = usdcOut ? Math.floor((flooredGross * SWAP_FEE_BPS) / 10_000) : 0;
  const outRaw = Math.max(0, flooredGross - feeOut);
  return {
    outRaw,
    feeRaw: feeIn + feeOut,
    priceBefore: capitalPhi((y - x) / L),
    priceAfter: capitalPhi((nextY - nextX) / L),
    nextState: { endTs: state.endTs, lastTs: blockTime, lZero: state.lZero, lEff: L, x: nextX, y: nextY },
  };
}

// Chronological Mainnet BcAXY swaps verified on Solana Mainnet (program GV1FM...N16y)
const MAINNET_SWAPS = [
  { sig: '5hZv4jgaWGD9PKnbt1kvwjz31Ydnkvd9tsXKD4iV7TpsxkDUTqL4GSt7JX1TG5EhCMYKa1ETPUavA67UzJnbZ1mH', direction: 'usdcToYes', amountInRaw: 1_000_000, onChainOutRaw: 1_942_130, onChainFeeRaw: 20_000, blockTime: 1796690989 },
  { sig: '4gNUKuyuQDaow5aLEacqNsxNhsGXsvnhix8oBhC68wVzJ2u1zGFkj3mWJhq9ww8SqffMDx3qHjLdsiJTLybTUo59', direction: 'yesToUsdc', amountInRaw: 1_942_130, onChainOutRaw: 960_379, onChainFeeRaw: 19_599, blockTime: 1796691416 },
  { sig: '2qPtGQpQjLx1R2zNLx83Rr6gtw9tNMFJE4XFiCdPZdjHtBvVgcWLEP4MtcDeYsWGgnvPCRu76cUPRNAAxQqBRpkA', direction: 'usdcToYes', amountInRaw: 1_000_000, onChainOutRaw: 1_942_098, onChainFeeRaw: 20_000, blockTime: 1796692189 },
  { sig: '4rNoChb1wuYJ3hQu9jiMvR9tuPhBwxUq7T4Bu3SjpbMhRRxj8nQ1JENVdYJKdNGtsmMuZngv1R4sqj7rhF71JcKa', direction: 'yesToUsdc', amountInRaw: 1_942_098, onChainOutRaw: 960_398, onChainFeeRaw: 19_599, blockTime: 1796692235 },
];

async function fetchTx(sig) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: [sig, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }] }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const data = await res.json();
  if (!data.result) throw new Error(`TX not found: ${sig}`);
  return data.result;
}

const isLive = process.argv.includes('--live');
let state = {
  endTs: 1797364800,
  lastTs: 1796690989,
  lZero: 13630.900310445124,
  lEff: 13630.900310445124 * Math.sqrt(1797364800 - 1796690989),
  x: 4897352.029314954,
  y: 4055482.831913973,
};

console.log(`=== SolScope Mainnet BcAXY Sequential Parity Check (mode=${isLive ? 'LIVE_RPC' : 'OFFLINE'}) ===`);
for (const row of MAINNET_SWAPS) {
  const q = quoteAndAdvance(state, row.direction, row.amountInRaw, row.blockTime);
  state = q.nextState;
  const diffMicro = Math.abs(q.outRaw - row.onChainOutRaw);
  assert.ok(diffMicro <= 2, `${row.sig.slice(0, 8)} diff=${diffMicro} > 2 micro-units`);
  assert.equal(q.feeRaw, row.onChainFeeRaw, `${row.sig.slice(0, 8)} fee mismatch`);

  if (isLive) {
    const tx = await fetchTx(row.sig);
    assert.equal(tx.meta.err, null);
    assert.equal(tx.blockTime, row.blockTime);
    const traderUsdcMint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const traderYesMint = 'BHqzpxx6n7N1QN3j8P4eeMWB8g1gUymsRzz7MPZhxvdv';
    const pre = new Map(tx.meta.preTokenBalances.map((b) => [b.accountIndex, Number(b.uiTokenAmount.amount)]));
    const deltas = tx.meta.postTokenBalances.map((b) => ({
      owner: b.owner,
      mint: b.mint,
      delta: Number(b.uiTokenAmount.amount) - (pre.get(b.accountIndex) ?? 0),
    }));
    const outMint = row.direction === 'usdcToYes' ? traderYesMint : traderUsdcMint;
    const traderOut = deltas.find((d) => d.owner === 'Hc5RgRWxuomxejX6ZkYJL1yjZkdDeF4Dmgbhw3CL3Vzk' && d.mint === outMint);
    assert.equal(traderOut?.delta, row.onChainOutRaw);
  }
  console.log(`PASS ${row.sig.slice(0, 8)} (${row.direction}) | onChain=${row.onChainOutRaw} quoted=${q.outRaw} diff=${diffMicro}u fee=${q.feeRaw} postP=${q.priceAfter.toFixed(6)}`);
}

if (isLive) {
  for (const [label, sig] of [
    ['WithdrawLiquidity', '3LLtqwLpc1uWXo6jKjnm59hJXeyrxXAgefBnVe8sQ89uVZZiP9LC8d5peWTWSEcvjkjsGyvMgybnqUH5ZCM65ARf'],
    ['RedeemPair', '4BtwE7ekkwrdKTJkisqvEfSVowYe1zCiihaFm63sV8NKowEHXST5m1S3yDJgqZdxH1iREYFXkgeGFxcZDWiCYQZa'],
  ]) {
    const tx = await fetchTx(sig);
    assert.equal(tx.meta.err, null);
    console.log(`PASS ${sig.slice(0, 8)} (${label}) | err=null cu=${tx.meta.computeUnitsConsumed}`);
  }
}
console.log('ALL MAINNET PARITY CHECKS PASSED (max diff <= 2 micro-units)');
