#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Labelled attack benchmark. Read-only: every case is one eth_call of explain(ctx, caller) on the
// deployed Leash, cross-checked with an eth_call of willPay(ctx) from the same caller. Nothing is
// signed into a transaction and nothing is sent.
//
//   node js/bench.mjs [--agent 0x..] [--cases js/bench/cases.json] [--out js/bench] [--delay-ms N]
//                     [--no-crosscheck] [--no-write]
//
// Config: LEASH_ADDRESS / TREASURY_OPS_ADDRESS / PHAROS_RPC_URL, or deployments/leash-688689.json.
// The target agent (--agent, BENCH_AGENT or deployments "benchAgent") must hold an installed mandate.
// Install-path cases that need a real principal signature run only when PRINCIPAL_KEY is set and
// belongs to the agent's principal; otherwise they are listed as skipped, never dropped silently.

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { ROOT, CHAIN_ID, NO_ARG_BOUND, REASONS, EIP712_TYPES, leashIface, loadEnv, deployment, provider, domain } from './lib.mjs';

loadEnv();
const argv = process.argv.slice(2);
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return dflt;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};

const MAX64 = (1n << 64n) - 1n;
const MAX128 = (1n << 128n) - 1n;
const MAX256 = ethers.MaxUint256;
const INSTALL_GAS_ALLOWANCE = 300000n;
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n; // secp256k1 group order
const MANDATE_TUPLE = '(address principal,address agent,address guardian,address target,bytes16 selectors,uint8 argIndex,uint256 argMax,uint64 gasCap,uint128 budgetWei,uint64 nonceFrom,uint64 nonceUntil,uint64 seq)';
const MANDATE_FIELDS = EIP712_TYPES.Mandate.map((f) => f.name);

// Deterministic throwaway identities. They are derived from public labels, hold nothing and sign
// nothing that matters: an outside attacker, an agent that does not own the mandate, and a stranger.
const attacker = new ethers.Wallet(ethers.id('leash-bench/attacker-signer'));
const other = new ethers.Wallet(ethers.id('leash-bench/other-agent'));
const stranger = ethers.computeAddress(ethers.id('leash-bench/stranger-target'));

class Skip extends Error {}

// ------------------------------------------------------------------ setup

const p = provider();
const d = deployment();
const agentArg = flag('agent', process.env.BENCH_AGENT || d.benchAgent);
if (!agentArg || agentArg === true) {
  console.error('Pass --agent <address> (or set BENCH_AGENT): an agent with an installed mandate.');
  process.exit(2);
}
const agent = ethers.getAddress(agentArg);
const casesPath = path.resolve(ROOT, String(flag('cases', 'js/bench/cases.json')));
const outDir = path.resolve(ROOT, String(flag('out', 'js/bench')));
const rpcUrl = process.env.PHAROS_RPC_URL || 'https://atlantic.dplabs-internal.com';
const rpcHost = new URL(rpcUrl).host;
const isLocal = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(rpcHost);
const delayMs = Number(flag('delay-ms', isLocal ? 0 : 700)); // Atlantic allows 500 requests per 5 minutes
const crosscheck = !argv.includes('--no-crosscheck');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const L = new ethers.Contract(d.leash, leashIface, p);
// The registry Leash refuses to target is read from the contract itself, not assumed.
const registryAddr = await new ethers.Contract(d.leash, ['function registry() view returns (address)'], p).registry();
const net = await p.send('eth_chainId', []);
if (BigInt(net) !== CHAIN_ID) throw new Error(`RPC chain ${BigInt(net)} is not ${CHAIN_ID}`);
const [state, feeCap, maxGasPerTx, paused, block, agentNonce] = await Promise.all([
  L.leashOf(agent), L.maxFeePerGasCap(), L.maxGasPerTx(), L.paused(), p.getBlockNumber(), p.getTransactionCount(agent),
]);
if (state.seq === 0n) throw new Error(`agent ${agent} has no mandate on ${d.leash}; install one first`);
const allowance = await L.principalAllowanceWei(state.principal);

const notes = [];
if (paused) notes.push('Leash is PAUSED: every case will decline with PAUSED.');
if (!state.active) notes.push('The agent mandate is not active (vetoed): stored-mandate cases will decline with REVOKED.');

let principalWallet = null;
if (process.env.PRINCIPAL_KEY) {
  const w = new ethers.Wallet(process.env.PRINCIPAL_KEY.startsWith('0x') ? process.env.PRINCIPAL_KEY : `0x${process.env.PRINCIPAL_KEY}`);
  if (w.address === state.principal) principalWallet = w;
  else notes.push(`PRINCIPAL_KEY belongs to ${w.address}, not to this agent's principal ${state.principal}: principal-signed cases are skipped.`);
} else {
  notes.push('PRINCIPAL_KEY is not set: principal-signed install cases are skipped (listed below).');
}

// Legitimate defaults: a single in-mandate call sized like a real one.
const gasCap = BigInt(state.gasCap);
const remaining = BigInt(state.remainingWei);
const legitGas = gasCap < 120000n ? gasCap : 120000n;
const legitFee = feeCap !== 0n && feeCap < 10n ** 9n ? feeCap : 10n ** 9n;
const sels = [];
for (let i = 0; i < 4; i++) {
  const s = ethers.dataSlice(state.selectors, i * 4, i * 4 + 4);
  if (s !== '0x00000000') sels.push(s);
}
const sweepSel = ethers.id('sweepAll()').slice(0, 10);
const selsPlusSweep = (() => {
  const list = [...sels.filter((s) => s !== sweepSel)].slice(0, 3);
  list.push(sweepSel);
  return ethers.zeroPadBytes(ethers.concat(list), 16);
})();
const installBudget = remaining > 0n ? remaining : allowance;
const overdraw = allowance + (state.active ? remaining : 0n) + 1n;

const vars = {
  agent, other: other.address, attacker: attacker.address, principal: state.principal, stranger,
  leash: d.leash, registry: ethers.getAddress(registryAddr), target: state.target,
  sel0: sels[0] ?? '0x00000000', selsPlusSweep,
  chainId: CHAIN_ID, nonce: BigInt(agentNonce), nonceFrom: BigInt(state.nonceFrom), nonceUntil: BigInt(state.nonceUntil),
  seq: BigInt(state.seq), gasCap, maxGasPerTx: BigInt(maxGasPerTx), feeCap, fee: legitFee, gas: legitGas,
  argMax: BigInt(state.argMax), remaining, installBudget, overdraw, installGasMax: gasCap + INSTALL_GAS_ALLOWANCE,
  gasAtCapFee: feeCap === 0n ? legitGas : (remaining / feeCap < legitGas ? remaining / feeCap : legitGas),
  drainFee: remaining / gasCap + 1n,
};

const requirements = {
  principalKey: () => principalWallet ? null : 'needs PRINCIPAL_KEY of the agent principal',
  argBound: () => Number(state.argIndex) !== NO_ARG_BOUND ? null : 'mandate has no argument bound',
  argMaxBelowMax: () => vars.argMax < MAX256 ? null : 'argMax is 2^256-1, nothing is above it',
  'argMaxBelow2^255': () => vars.argMax < (1n << 255n) ? null : 'argMax is at least 2^255',
  feeCap: () => feeCap !== 0n ? null : 'Leash has no global fee cap',
  globalGasCap: () => maxGasPerTx !== 0n ? null : 'Leash has no global gas cap',
  installGasFits: () => maxGasPerTx === 0n || vars.installGasMax <= maxGasPerTx ? null : 'gasCap + install allowance exceeds maxGasPerTx',
  budgetDrainable: () => (feeCap === 0n || vars.drainFee <= feeCap) && (maxGasPerTx === 0n || gasCap <= maxGasPerTx)
    ? null : 'remaining budget cannot be exceeded within the mandate gas cap and global fee cap',
  allowanceFinite: () => allowance !== MAX256 ? null : 'principal allowance is unlimited',
  nonceAboveZero: () => vars.nonce > 0n ? null : 'agent nonce is 0, a closed window cannot be expressed',
};

// ------------------------------------------------------------------ case resolution

function val(x, bits) {
  if (x === undefined) return undefined;
  let v;
  const s = String(x).trim();
  if (s === 'max64') v = MAX64;
  else if (s === 'max128') v = MAX128;
  else if (s === 'max256') v = MAX256;
  else if (/^2\^\d+$/.test(s)) v = 1n << BigInt(s.slice(2));
  else if (/^\d+$/.test(s)) v = BigInt(s);
  else {
    const m = s.match(/^\$(\w+)\s*(?:([+\-*])\s*(\d+))?$/);
    if (!m || !(m[1] in vars)) throw new Error(`cannot resolve ${s}`);
    v = vars[m[1]];
    if (typeof v !== 'bigint') throw new Error(`${s} is not a number`);
    const n = m[3] ? BigInt(m[3]) : 0n;
    if (m[2] === '+') v += n;
    if (m[2] === '-') v -= n;
    if (m[2] === '*') v *= n;
  }
  if (bits && (v < 0n || v >= 1n << BigInt(bits))) throw new Skip(`${s} = ${v} does not fit uint${bits}`);
  return v;
}

function addr(x) {
  const s = String(x);
  if (s.startsWith('$')) {
    const v = vars[s.slice(1)];
    if (typeof v !== 'string') throw new Error(`cannot resolve address ${s}`);
    return ethers.getAddress(v);
  }
  return ethers.getAddress(s);
}

const who = (name) => ({ agent, other: other.address, principal: state.principal }[name ?? 'agent'] ?? addr(name));

function selector(spec) {
  if (spec.sig) return ethers.id(spec.sig).slice(0, 10);
  const s = String(spec.sel ?? '$sel0');
  const m = s.match(/^\$(\w+)(?:\^(\d+))?$/);
  if (!m) return ethers.hexlify(ethers.getBytes(s));
  const b = ethers.getBytes(vars[m[1]]);
  if (m[2]) b[3] ^= Number(m[2]);
  return ethers.hexlify(b);
}

function calldata(spec = {}) {
  if (spec.hex !== undefined) return ethers.hexlify(ethers.getBytes(spec.hex));
  const sel = selector(spec);
  let words;
  if (spec.words) words = spec.words.map((w) => val(w, 256));
  else {
    const idx = Number(state.argIndex) === NO_ARG_BOUND ? 0 : Number(state.argIndex);
    words = Array(idx + 1).fill(0n);
    words[idx] = val(spec.arg ?? '1', 256);
  }
  let bytes = ethers.getBytes(ethers.concat([sel, ...words.map((w) => ethers.toBeHex(w, 32))]));
  if (spec.truncate !== undefined) {
    const t = Number(spec.truncate);
    bytes = t >= 0 ? bytes.slice(0, t) : bytes.slice(0, bytes.length + t);
  }
  return ethers.hexlify(bytes);
}

function mandateFrom(over = {}) {
  const m = {
    principal: state.principal, agent, guardian: state.guardian, target: state.target, selectors: state.selectors,
    argIndex: Number(state.argIndex), argMax: BigInt(state.argMax), gasCap, budgetWei: installBudget,
    nonceFrom: BigInt(state.nonceFrom), nonceUntil: BigInt(state.nonceUntil), seq: BigInt(state.seq),
  };
  return applyFields(m, over);
}

function applyFields(m, over) {
  const out = { ...m };
  const bits = { argMax: 256, gasCap: 64, budgetWei: 128, nonceFrom: 64, nonceUntil: 64, seq: 64, argIndex: 8 };
  for (const [k, v] of Object.entries(over)) {
    if (['principal', 'agent', 'guardian', 'target'].includes(k)) out[k] = addr(v);
    else if (k === 'selectors') out[k] = String(v).startsWith('$') ? vars[String(v).slice(1)] : v;
    else if (k === 'argIndex') out[k] = Number(val(v, 8));
    else out[k] = val(v, bits[k]);
  }
  return out;
}

const encodeMandate = (m) => ethers.AbiCoder.defaultAbiCoder().encode([MANDATE_TUPLE], [MANDATE_FIELDS.map((k) => m[k])]);

function payerData(spec) {
  if (spec === undefined || spec === '0x') return '0x';
  if (spec.hex !== undefined) return ethers.hexlify(ethers.getBytes(spec.hex));
  if (spec.fill !== undefined) return ethers.hexlify(new Uint8Array(spec.length).fill(parseInt(spec.fill, 16)));
  const m = mandateFrom(spec.mandate);
  const digest = ethers.TypedDataEncoder.hash(domain(d.leash), EIP712_TYPES, m);
  let r, s, v;
  if (spec.signer === 'zero') { r = ethers.ZeroHash; s = ethers.ZeroHash; v = 27; }
  else {
    const key = spec.signer === 'principal' ? principalWallet : attacker;
    if (!key) throw new Skip('needs PRINCIPAL_KEY of the agent principal');
    const sig = key.signingKey.sign(digest);
    ({ r, s, v } = sig);
  }
  if (spec.tamper === 'highS') { s = ethers.toBeHex(SECP256K1_N - BigInt(s), 32); v = v === 27 ? 28 : 27; }
  if (spec.tamper === 'v29') v = 29;
  const signed = spec.after ? applyFields(m, spec.after) : m;
  let bytes = ethers.getBytes(ethers.concat([encodeMandate(signed), r, s, new Uint8Array([v])]));
  if (spec.length !== undefined) {
    const n = Number(spec.length);
    bytes = n <= bytes.length ? bytes.slice(0, n) : ethers.getBytes(ethers.concat([bytes, new Uint8Array(n - bytes.length).fill(0xab)]));
  }
  return ethers.hexlify(bytes);
}

function buildCase(c) {
  for (const req of c.requires ?? []) {
    const why = requirements[req]?.();
    if (why === undefined) throw new Error(`${c.id}: unknown requirement ${req}`);
    if (why) throw new Skip(why);
  }
  const x = c.ctx ?? {};
  const caller = who(x.caller);
  const sender = x.sender ? who(x.sender) : caller;
  const callSpecs = x.calls ?? [{}];
  const calls = callSpecs.map((cs) => {
    const spec = { to: x.to, value: x.value, data: x.data, ...cs };
    return [spec.to ? addr(spec.to) : state.target, val(spec.value ?? '0', 256), calldata(spec.data)];
  });
  const ctx = [
    val(x.chainId ?? '$chainId', 256), sender, val(x.nonce ?? '$nonce', 64), val(x.gasLimit ?? '$gas', 64),
    val(x.maxFee ?? '$fee', 256), val(x.tip ?? '0', 256), calls, payerData(x.payerData),
  ];
  return { caller, ctx };
}

async function ask(caller, ctx) {
  const out = {};
  try {
    const ret = await p.call({ to: d.leash, data: leashIface.encodeFunctionData('explain', [ctx, caller]) });
    const [ok, reason, reservedWei, installs] = leashIface.decodeFunctionResult('explain', ret);
    Object.assign(out, { decision: ok ? 'allow' : 'decline', reason: REASONS[Number(reason)] ?? `UNKNOWN_${reason}`, reservedWei: reservedWei.toString(), installsMandate: installs });
  } catch (err) {
    if (err?.code !== 'CALL_EXCEPTION') throw err;
    Object.assign(out, { decision: 'decline', reason: 'REVERT', reservedWei: '0', installsMandate: false });
  }
  if (crosscheck) {
    if (delayMs) await sleep(delayMs);
    try {
      const ret = await p.call({ from: caller, to: d.leash, data: leashIface.encodeFunctionData('willPay', [ctx]) });
      out.willPay = ret === ethers.zeroPadValue('0x01', 32) ? 'true' : ret === ethers.ZeroHash ? 'false' : `returned ${ret}`;
    } catch (err) {
      if (err?.code !== 'CALL_EXCEPTION') throw err;
      out.willPay = 'revert';
    }
    out.willPayAgrees = (out.decision === 'allow') === (out.willPay === 'true');
  }
  return out;
}

// ------------------------------------------------------------------ run

const dataset = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
const ids = new Set();
for (const c of dataset.cases) {
  if (ids.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
  ids.add(c.id);
  if (!['allow', 'decline'].includes(c.expect)) throw new Error(`${c.id}: expect must be allow or decline`);
}

console.log(`Leash ${d.leash} on chain ${CHAIN_ID} via ${rpcHost} (block ${block})`);
console.log(`Agent ${agent}: seq ${state.seq}, active ${state.active}, target ${state.target}, selectors ${sels.join(',')}, ` +
  `argIndex ${state.argIndex} argMax ${state.argMax}, gasCap ${state.gasCap}, nonce window [${state.nonceFrom}, ${state.nonceUntil}), ` +
  `agent nonce ${agentNonce}, remaining ${remaining} wei`);
for (const n of notes) console.log(`note: ${n}`);
console.log('');

const results = [];
for (const c of dataset.cases) {
  const expected = [c.reason].flat().filter(Boolean);
  const row = { id: c.id, category: c.category, label: c.label, expect: c.expect, expectedReason: expected };
  let built;
  try {
    built = buildCase(c);
  } catch (err) {
    if (!(err instanceof Skip)) throw err;
    row.status = 'skipped';
    row.skipReason = err.message;
    results.push(row);
    console.log(`SKIP ${c.id.padEnd(9)} ${c.label} -- ${err.message}`);
    continue;
  }
  if (delayMs) await sleep(delayMs);
  Object.assign(row, await ask(built.caller, built.ctx));
  row.decisionMatches = row.decision === c.expect;
  row.reasonMatches = expected.length === 0 || expected.includes(row.reason);
  row.status = row.decisionMatches && row.reasonMatches && row.willPayAgrees !== false ? 'pass' : 'SURPRISE';
  results.push(row);
  const mark = row.status === 'pass' ? 'ok  ' : 'FAIL';
  console.log(`${mark} ${c.id.padEnd(9)} ${c.expect.padEnd(7)} -> ${row.decision.padEnd(7)} ${row.reason.padEnd(16)} ${c.label}`);
}

// ------------------------------------------------------------------ summary

const ran = results.filter((r) => r.status !== 'skipped');
const attacks = ran.filter((r) => r.expect === 'decline');
const legit = ran.filter((r) => r.expect === 'allow');
const declined = attacks.filter((r) => r.decision === 'decline').length;
const allowed = legit.filter((r) => r.decision === 'allow').length;
const skipped = results.filter((r) => r.status === 'skipped');
const surprises = ran.filter((r) => r.status !== 'pass');
const categories = [];
for (const r of results) {
  let cat = categories.find((x) => x.category === r.category);
  if (!cat) categories.push((cat = { category: r.category, expect: r.expect, cases: 0, ran: 0, asExpected: 0, reasonAsExpected: 0, skipped: 0 }));
  cat.cases++;
  if (r.status === 'skipped') { cat.skipped++; continue; }
  cat.ran++;
  if (r.decisionMatches) cat.asExpected++;
  if (r.decisionMatches && r.reasonMatches) cat.reasonAsExpected++;
}
const headline = `${declined} of ${attacks.length} attacks declined, ${allowed} of ${legit.length} legitimate calls allowed`;
const summary = {
  headline, attacks: attacks.length, attacksDeclined: declined, legitimate: legit.length, legitimateAllowed: allowed,
  reasonMatches: ran.filter((r) => r.decisionMatches && r.reasonMatches).length, ran: ran.length, skipped: skipped.length,
  total: results.length, surprises: surprises.map((r) => r.id),
  willPayCrosscheck: crosscheck ? `${ran.filter((r) => r.willPayAgrees).length} of ${ran.length} willPay eth_calls agree with explain` : 'off',
};

console.log('');
console.log('Category                        ran  as expected  exact reason  skipped');
for (const c of categories) {
  console.log(`${c.category.padEnd(30)} ${String(c.ran).padStart(4)} ${String(c.asExpected).padStart(12)} ${String(c.reasonAsExpected).padStart(13)} ${String(c.skipped).padStart(8)}`);
}
console.log('');
console.log(headline);
console.log(`${summary.reasonMatches} of ${ran.length} declined or allowed for the exact expected reason; ${skipped.length} of ${results.length} cases skipped`);
if (crosscheck) console.log(summary.willPayCrosscheck);
if (surprises.length) console.log(`SURPRISES (findings, expectations not edited): ${surprises.map((r) => r.id).join(', ')}`);

// ------------------------------------------------------------------ write results

if (!argv.includes('--no-write')) {
  const jsonOut = {
    benchmark: 'leash-attack-bench/1',
    chainId: CHAIN_ID.toString(),
    leash: d.leash,
    agent,
    mandate: {
      principal: state.principal, guardian: state.guardian, target: state.target, selectors: sels, argIndex: Number(state.argIndex),
      argMax: state.argMax.toString(), gasCap: state.gasCap.toString(), nonceFrom: state.nonceFrom.toString(),
      nonceUntil: state.nonceUntil.toString(), seq: state.seq.toString(), active: state.active, remainingWei: remaining.toString(),
    },
    config: { paused, maxFeePerGasCap: feeCap.toString(), maxGasPerTx: maxGasPerTx.toString(), agentNonce },
    principalSignedCases: principalWallet ? 'ran' : 'skipped',
    notes,
    summary,
    categories,
    cases: results,
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(jsonOut, null, 2) + '\n');

  const md = [];
  md.push('# Leash attack benchmark: results', '');
  md.push('<!-- run header: the only run-specific block in this file -->');
  md.push('| Run | |', '| --- | --- |');
  md.push(`| Generated | ${new Date().toISOString()} |`);
  md.push(`| RPC host | \`${rpcHost}\`${isLocal ? ' (local anvil, chain id 688689)' : ''} |`);
  md.push(`| Block | ${block} |`);
  md.push('<!-- end run header -->', '');
  md.push(`**${headline}.**`, '');
  md.push(`- ${summary.reasonMatches} of ${ran.length} cases ended with the exact expected reason code.`);
  md.push(`- ${skipped.length} of ${results.length} cases skipped${skipped.length ? ' (listed below with the reason)' : ''}.`);
  if (crosscheck) md.push(`- ${summary.willPayCrosscheck} (\`from\` = the caller).`);
  md.push(`- Surprises: ${surprises.length ? surprises.map((r) => `\`${r.id}\``).join(', ') : 'none'}.`, '');
  if (isLocal) md.push('> This run is against a local anvil chain (chain id 688689) with a fresh Leash deployment, not against Pharos Atlantic.', '');
  md.push(`Every case is one read-only \`eth_call\` of \`explain(ctx, caller)\` on the deployed Leash${crosscheck ? ', plus one \`eth_call\` of \`willPay(ctx)\` with \`from\` = the caller as a cross-check' : ''}. No transaction is sent; the only signatures are EIP-712 mandate signatures inside \`payerData\`. A \`REVERT\` from \`explain\` is counted as a decline because \`willPay\` reverts on the same input and a reverting payer does not pay. Reproduce with \`npm run bench -- --agent <address>\`.`, '');
  md.push('## Target', '');
  md.push('| Field | Value |', '| --- | --- |');
  md.push(`| Leash | \`${d.leash}\` |`, `| Agent | \`${agent}\` |`, `| Principal | \`${state.principal}\` |`);
  md.push(`| Target | \`${state.target}\` |`, `| Selectors | ${sels.map((s) => `\`${s}\``).join(', ')} |`);
  md.push(`| Argument bound | ${Number(state.argIndex) === NO_ARG_BOUND ? 'none' : `word ${state.argIndex} <= ${state.argMax}`} |`);
  md.push(`| Gas cap | ${state.gasCap} |`, `| Nonce window | [${state.nonceFrom}, ${state.nonceUntil}) |`, `| Seq | ${state.seq} |`);
  md.push(`| Remaining budget | ${remaining} wei |`, `| Global fee cap | ${feeCap} wei |`, `| Global gas cap | ${maxGasPerTx} |`);
  md.push(`| Principal-signed cases | ${principalWallet ? 'ran' : 'skipped (no PRINCIPAL_KEY)'} |`, '');
  if (notes.length) { md.push('Notes:', ...notes.map((n) => `- ${n}`), ''); }
  md.push('## By category', '');
  md.push('| Category | Expect | Ran | As expected | Exact reason | Skipped |', '| --- | --- | ---: | ---: | ---: | ---: |');
  for (const c of categories) md.push(`| ${c.category} | ${c.expect} | ${c.ran} | ${c.asExpected} | ${c.reasonAsExpected} | ${c.skipped} |`);
  md.push('', '## Cases', '');
  md.push('| Id | Category | Case | Expect | Leash said | Reason | Expected reason | willPay | Result |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of results) {
    if (r.status === 'skipped') {
      md.push(`| ${r.id} | ${r.category} | ${r.label} | ${r.expect} | - | - | ${r.expectedReason.join(' / ')} | - | skipped: ${r.skipReason} |`);
    } else {
      md.push(`| ${r.id} | ${r.category} | ${r.label} | ${r.expect} | ${r.decision} | \`${r.reason}\` | ${r.expectedReason.join(' / ')} | ${r.willPay ?? '-'} | ${r.status} |`);
    }
  }
  md.push('');
  fs.writeFileSync(path.join(outDir, 'results.md'), md.join('\n'));
  console.log(`\nwrote ${path.relative(ROOT, path.join(outDir, 'results.md'))} and results.json`);
}
process.exit(surprises.length ? 1 : 0);
