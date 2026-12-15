// SPDX-License-Identifier: Apache-2.0
// Shared helpers for the Leash CLI: config, ABI, mandate signing, previews, 0x53 send, fee attribution.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { signSponsoredTransaction } from './tx53.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CHAIN_ID = 688689n;
export const REGISTRY = '0x6971878d08a820dcd2ac83a879752788ade4f6c5';
export const DEFAULT_RPC = 'https://atlantic.dplabs-internal.com';
export const EXPLORER = 'https://atlantic.pharosscan.xyz';
export const NO_ARG_BOUND = 255;

export const REASONS = [
  'OK', 'PAUSED', 'WRONG_CHAIN', 'SENDER_MISMATCH', 'NOT_SINGLE_CALL', 'NONZERO_VALUE', 'SELF_TARGET',
  'FEE_CAP', 'GLOBAL_GAS_CAP', 'NO_MANDATE', 'REVOKED', 'BAD_PAYER_DATA', 'BAD_MANDATE', 'WRONG_AGENT',
  'STALE_SEQ', 'BAD_SIGNATURE', 'NO_ALLOWANCE', 'NONCE_WINDOW', 'WRONG_TARGET', 'SELECTOR', 'ARG_MISSING',
  'ARG_BOUND', 'GAS_CAP', 'BUDGET',
];

const CTX = '(uint256 chainId,address sender,uint64 nonce,uint64 gasLimit,uint256 maxFeePerGas,uint256 effectivePriorityFeePerGas,(address to,uint256 value,bytes data)[] calls,bytes payerData)';
const MANDATE = '(address principal,address agent,address guardian,address target,bytes16 selectors,uint8 argIndex,uint256 argMax,uint64 gasCap,uint128 budgetWei,uint64 nonceFrom,uint64 nonceUntil,uint64 seq)';
const LEASH_STATE = '(address principal,uint64 seq,bool active,uint8 argIndex,address target,uint64 gasCap,address guardian,uint64 nonceFrom,bytes16 selectors,uint128 remainingWei,uint64 nonceUntil,uint256 argMax)';

export const leashIface = new ethers.Interface([
  `function willPay(${CTX} ctx) returns (bool)`,
  `function preview(${CTX} ctx) view returns (bool ok, uint8 reason, uint256 reservedWei, bool installsMandate)`,
  `function explain(${CTX} ctx, address caller) view returns (bool ok, uint8 reason, uint256 reservedWei, bool installsMandate)`,
  `function leashOf(address agent) view returns (${LEASH_STATE})`,
  `function mandateDigest(${MANDATE} m) view returns (bytes32)`,
  'function principalAllowanceWei(address) view returns (uint256)',
  'function setPrincipalAllowance(address principal, uint256 allowanceWei)',
  'function setConfig(bool paused, uint256 maxFeePerGasCap, uint64 maxGasPerTx)',
  'function veto(address agent)',
  'function operator() view returns (address)',
  'function paused() view returns (bool)',
  'function maxFeePerGasCap() view returns (uint256)',
  'function maxGasPerTx() view returns (uint64)',
  'function setVaultMaxGasPrice(uint256 priceWei)',
  'function fundAndLock() payable',
  'function lockedBalance() view returns (uint256)',
  'function supportsInterface(bytes4) view returns (bool)',
  'event Sponsored(address indexed agent, address indexed principal, uint64 nonce, bytes4 selector, uint256 reservedWei, uint256 remainingWei)',
  'event MandateInstalled(address indexed agent, address indexed principal, uint64 seq, bytes32 digest, uint256 budgetWei)',
  'event Vetoed(address indexed agent, address indexed by, uint256 refundedWei)',
]);

export const registryIface = new ethers.Interface([
  'function lockedBalanceOf(address) view returns (uint256)',
  'function maxGasPriceOf(address) view returns (uint256)',
  'function withdrawalOf(address) view returns (uint256 amount, uint256 readyBlock)',
]);

export const opsIface = new ethers.Interface([
  'function rebalance(uint256 amount)',
  'function sweepAll()',
  'function rebalancedBy(address) view returns (uint256)',
]);

// ------------------------------------------------------------------ config

export function loadEnv() {
  for (const f of ['.env', '.private/keys.env', '.private/principal.env']) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

export function deployment() {
  const p = path.join(ROOT, 'deployments', 'leash-688689.json');
  const file = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
  const leash = process.env.LEASH_ADDRESS || file.leash;
  const target = process.env.TREASURY_OPS_ADDRESS || file.treasuryOps;
  if (!leash || !target) throw new Error('Set LEASH_ADDRESS and TREASURY_OPS_ADDRESS, or create deployments/leash-688689.json');
  return { ...file, leash: ethers.getAddress(leash), treasuryOps: ethers.getAddress(target) };
}

export function provider() {
  const req = new ethers.FetchRequest(process.env.PHAROS_RPC_URL || DEFAULT_RPC);
  req.timeout = 20000;
  req.setHeader('User-Agent', 'leash-cli/1.0');
  return new ethers.JsonRpcProvider(req, Number(CHAIN_ID), { staticNetwork: true, batchMaxCount: 1 });
}

export function wallet(envName, p) {
  const key = process.env[envName];
  if (!key) throw new Error(`${envName} is not set (put it in .private/keys.env, never in git)`);
  return new ethers.Wallet(key.startsWith('0x') ? key : `0x${key}`, p);
}

// ------------------------------------------------------------------ mandates

export function packSelectors(sigsOrSelectors) {
  const sels = sigsOrSelectors.map((s) => (/^0x[0-9a-fA-F]{8}$/.test(s) ? s : ethers.id(s).slice(0, 10)));
  if (sels.length < 1 || sels.length > 4) throw new Error('1..4 selectors');
  return ethers.zeroPadBytes(ethers.concat(sels), 16);
}

export const EIP712_TYPES = {
  Mandate: [
    { name: 'principal', type: 'address' },
    { name: 'agent', type: 'address' },
    { name: 'guardian', type: 'address' },
    { name: 'target', type: 'address' },
    { name: 'selectors', type: 'bytes16' },
    { name: 'argIndex', type: 'uint8' },
    { name: 'argMax', type: 'uint256' },
    { name: 'gasCap', type: 'uint64' },
    { name: 'budgetWei', type: 'uint128' },
    { name: 'nonceFrom', type: 'uint64' },
    { name: 'nonceUntil', type: 'uint64' },
    { name: 'seq', type: 'uint64' },
  ],
};

export const domain = (leash) => ({ name: 'Leash', version: '1', chainId: CHAIN_ID, verifyingContract: leash });

const MANDATE_FIELDS = EIP712_TYPES.Mandate.map((f) => f.name);

/** Signs a mandate and returns `payerData = abi.encode(mandate) ‖ r ‖ s ‖ v` (449 bytes). */
export async function signMandate(principalWallet, leash, mandate) {
  return signMandateAs(principalWallet, leash, { ...mandate, principal: principalWallet.address });
}

/**
 * Signs `mandate` exactly as given (its `principal` field is kept) with any key. A mandate whose
 * `principal` is not the signer is a forgery: Leash declines it as BAD_SIGNATURE. Used by tests.
 */
export async function signMandateAs(signerWallet, leash, mandate) {
  const m = { ...mandate };
  const sig = ethers.Signature.from(await signerWallet.signTypedData(domain(leash), EIP712_TYPES, m));
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode([MANDATE], [MANDATE_FIELDS.map((k) => m[k])]);
  const payerData = ethers.concat([encoded, sig.r, sig.s, new Uint8Array([sig.v])]);
  return { mandate: m, payerData: ethers.hexlify(payerData), digest: ethers.TypedDataEncoder.hash(domain(leash), EIP712_TYPES, m) };
}

// ------------------------------------------------------------------ previews and sending

export function buildCtx({ sender, nonce, gasLimit, maxFeePerGas, tip = 0n, to, data, value = 0n, payerData = '0x' }) {
  return [CHAIN_ID, sender, nonce, gasLimit, maxFeePerGas, tip, [[to, value, data]], payerData];
}

export async function previewLeash(p, leash, ctxArgs) {
  const ret = await p.call({ to: leash, from: ctxArgs.sender, data: leashIface.encodeFunctionData('preview', [buildCtx(ctxArgs)]) });
  const [ok, reason, reservedWei, installsMandate] = leashIface.decodeFunctionResult('preview', ret);
  return { ok, reason: REASONS[Number(reason)] ?? `UNKNOWN_${reason}`, reservedWei, installsMandate };
}

/**
 * Picks maxFeePerGas for a sponsored call. Never returns a fee above the payer's registry gas-price
 * cap (when one is set) or below the current base fee: such a 0x53 cannot be admitted, so this throws
 * instead of letting the caller sign and send it.
 */
export async function feeParams(p, payer) {
  const reg = new ethers.Contract(REGISTRY, registryIface, p);
  const [cap, block] = await Promise.all([reg.maxGasPriceOf(payer), p.getBlock('latest')]);
  const base = block?.baseFeePerGas ?? 1_000_000_000n;
  if (cap > 0n && cap < base) {
    throw new Error(
      `payer ${payer} registry gas-price cap (${cap} wei) is below the current base fee (${base} wei): ` +
        'no 0x53 it sponsors can be admitted right now; raise the vault cap or wait for the base fee to fall',
    );
  }
  let fee;
  if (process.env.LEASH_MAX_FEE_WEI) {
    fee = BigInt(process.env.LEASH_MAX_FEE_WEI);
    if (cap > 0n && fee > cap) throw new Error(`LEASH_MAX_FEE_WEI (${fee} wei) is above the payer's registry cap (${cap} wei)`);
    if (fee < base) throw new Error(`LEASH_MAX_FEE_WEI (${fee} wei) is below the current base fee (${base} wei)`);
  } else {
    fee = cap > 0n && cap < base * 2n ? cap : base;
  }
  return { maxFeePerGas: fee, maxPriorityFeePerGas: 0n, baseFee: base, payerCap: cap };
}

/** Sizes gasLimit from a payer-aware estimate (capped), falling back to `fallback`. */
export async function sizeGas(p, { from, to, data, payer, payerData, cap, fallback = 150000n }) {
  try {
    const est = await p.send('eth_estimateGas', [{ from, to, data, payer, payerData, gas: ethers.toQuantity(cap) }]);
    const g = (BigInt(est) * 12n) / 10n;
    return g > cap ? cap : g;
  } catch {
    return fallback > cap ? cap : fallback;
  }
}

/** Signs and broadcasts a 0x53 transaction; returns the hash and an outcome after waiting. */
export async function send53(p, senderWallet, { to, data, payer, payerData = '0x', gasLimit, fee, timeoutMs = 90000 }) {
  const nonce = await p.getTransactionCount(senderWallet.address, 'pending');
  const tx = {
    chainId: CHAIN_ID, nonce, maxPriorityFeePerGas: fee.maxPriorityFeePerGas, maxFeePerGas: fee.maxFeePerGas,
    gasLimit, to, value: 0n, data, accessList: [], payer, payerData,
  };
  const signed = signSponsoredTransaction(senderWallet, tx);
  try {
    await p.send('eth_sendRawTransaction', [signed.raw]);
  } catch (err) {
    const msg = err?.error?.message || err?.info?.error?.message || err?.shortMessage || String(err?.message || err);
    return { outcome: 'REJECTED_BEFORE_INCLUSION', hash: signed.hash, nonce, gasLimit, error: msg };
  }
  const receipt = await p.waitForTransaction(signed.hash, 1, timeoutMs).catch(() => null);
  if (!receipt) return { outcome: 'INCONCLUSIVE_TIMEOUT', hash: signed.hash, nonce, gasLimit };
  return { outcome: 'INCLUDED', hash: signed.hash, nonce, gasLimit, status: receipt.status, block: receipt.blockNumber };
}

// ------------------------------------------------------------------ attribution

/**
 * Re-derives who paid for a mined transaction using only public RPC state:
 * receipt fields, the sender's balance around the block, the agent's Leash budget around the block,
 * the payer's locked vault balance around the block, and decoded Leash events.
 */
export async function attribute(p, hash, { leash } = {}) {
  const [tx, rc] = await Promise.all([p.send('eth_getTransactionByHash', [hash]), p.getTransactionReceipt(hash)]);
  if (!rc) return { hash, found: false };
  const sender = ethers.getAddress(rc.from);
  const block = rc.blockNumber;
  const before = ethers.toQuantity(block - 1);
  const at = ethers.toQuantity(block);
  const gasUsed = rc.gasUsed;
  const price = rc.gasPrice ?? BigInt(tx?.effectiveGasPrice ?? 0);
  const fee = gasUsed * price;
  const payer = tx?.payer ? ethers.getAddress(tx.payer) : leash;

  const bal = async (tag) => BigInt(await p.send('eth_getBalance', [sender, tag]));
  const call = async (to, iface, fn, args, tag) =>
    iface.decodeFunctionResult(fn, await p.send('eth_call', [{ to, data: iface.encodeFunctionData(fn, args) }, tag]));

  const out = {
    hash, block, status: rc.status, sender, payer, type: tx?.type, nonce: tx ? Number(BigInt(tx.nonce)) : null,
    gasLimit: tx ? BigInt(tx.gas).toString() : null, gasUsed: gasUsed.toString(), effectiveGasPriceWei: price.toString(),
    feeWei: fee.toString(),
  };
  try {
    const [b0, b1] = await Promise.all([bal(before), bal(at)]);
    out.senderBalanceBefore = b0.toString();
    out.senderBalanceAfter = b1.toString();
    out.senderDeltaWei = (b1 - b0).toString();
  } catch (e) { out.senderBalanceError = String(e.message || e); }
  if (payer) {
    try {
      const [v0, v1] = await Promise.all([
        call(REGISTRY, registryIface, 'lockedBalanceOf', [payer], before),
        call(REGISTRY, registryIface, 'lockedBalanceOf', [payer], at),
      ]);
      out.vaultBefore = v0[0].toString();
      out.vaultAfter = v1[0].toString();
      out.vaultDeltaWei = (v1[0] - v0[0]).toString();
    } catch (e) { out.vaultError = String(e.message || e); }
  }
  if (leash) {
    try {
      const [l0, l1] = await Promise.all([
        call(leash, leashIface, 'leashOf', [sender], before),
        call(leash, leashIface, 'leashOf', [sender], at),
      ]);
      out.budgetBefore = l0[0].remainingWei.toString();
      out.budgetAfter = l1[0].remainingWei.toString();
      out.mandateActiveAfter = l1[0].active;
    } catch (e) { out.budgetError = String(e.message || e); }
  }
  out.events = [];
  for (const log of rc.logs) {
    if (leash && ethers.getAddress(log.address) !== ethers.getAddress(leash)) continue;
    try {
      const ev = leashIface.parseLog(log);
      if (ev) out.events.push({ name: ev.name, args: Object.fromEntries(ev.fragment.inputs.map((i, k) => [i.name, String(ev.args[k])])) });
    } catch { /* not a Leash event */ }
  }
  const senderPaidGas = out.senderDeltaWei !== undefined && BigInt(out.senderDeltaWei) === -fee && fee > 0n;
  const senderUnchanged = out.senderDeltaWei !== undefined && BigInt(out.senderDeltaWei) === 0n;
  out.whoPaid = senderUnchanged ? 'PAYER' : senderPaidGas ? 'SENDER' : 'UNCLEAR';
  out.explorer = `${EXPLORER}/tx/${hash}`;
  return out;
}

export const fmt = (wei) => `${ethers.formatEther(BigInt(wei))} PROS`;
export const json = (o) => JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2);
