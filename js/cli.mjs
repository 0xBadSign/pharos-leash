#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Leash CLI. Commands are read-only or dry-run unless --broadcast is passed.
//
//   status [--agent A]                      config, vault, allowance, agent state
//   grant --pros 0.05                       operator: give the principal a gas allowance
//   sign-mandate --agent A [--budget-pros 0.004 --gas-cap 150000 --arg-max 1000 --span 50 --seq N]
//                [--selectors "rebalance(uint256),sweepAll()" --arg-index 0|none]
//                [--allow-shared-arg-bound] [--allow-seq-gap]
//   act --agent A --call "rebalance(5)" [--install file] [--force] [--broadcast]
//   veto --agent A [--broadcast]            guardian/operator kill switch
//   agent --agent A [--steps 6] [--broadcast]   preflight-gated agent loop
//   boundaries [--broadcast]                full boundary suite, predictions committed first
//   lifecycle [--predict-only | [--broadcast] --predictions file]   post-veto lifecycle suite
//   attribute <txHash>                      keyless fee attribution for one tx
//   verify [file]                           keyless re-check of boundaries.json (+ lifecycle.json)

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ethers } from 'ethers';
import {
  ROOT, NO_ARG_BOUND, REGISTRY, leashIface, registryIface, opsIface, loadEnv, deployment, provider, wallet,
  packSelectors, signMandate, signMandateAs, previewLeash, feeParams, sizeGas, send53, attribute, fmt, json,
} from './lib.mjs';

/** Mirrors LeashSponsor constants. */
const INSTALL_GAS_ALLOWANCE = 300000n;
const VETO_SEQ_JUMP = 1n << 32n;
const MAX_SEQ_GAP = VETO_SEQ_JUMP - 1n;

loadEnv();
const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return dflt;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
};
const BROADCAST = argv.includes('--broadcast');
const p = provider();

const agentWallet = (label) => {
  const l = String(label).toUpperCase();
  return wallet(['A', 'B', 'C'].includes(l) ? `PRIVATE_KEY_${l}` : l, p);
};

function parseCall(spec) {
  const m = String(spec).match(/^(\w+)\((.*)\)$/);
  if (!m) throw new Error(`bad --call ${spec}`);
  const args = m[2].trim() ? m[2].split(',').map((s) => s.trim()) : [];
  return opsIface.encodeFunctionData(m[1], args);
}

function save(rel, obj) {
  const f = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, json(obj) + '\n');
  return f;
}

// ------------------------------------------------------------------ commands

async function status() {
  const d = deployment();
  const leash = new ethers.Contract(d.leash, leashIface, p);
  const reg = new ethers.Contract(REGISTRY, registryIface, p);
  const principal = process.env.PRINCIPAL_KEY ? wallet('PRINCIPAL_KEY', p).address : null;
  const [op, paused, feeCap, gasCap, locked, cap, wd, block] = await Promise.all([
    leash.operator(), leash.paused(), leash.maxFeePerGasCap(), leash.maxGasPerTx(),
    reg.lockedBalanceOf(d.leash), reg.maxGasPriceOf(d.leash), reg.withdrawalOf(d.leash), p.getBlock('latest'),
  ]);
  const out = {
    block: block.number, baseFeeWei: block.baseFeePerGas, leash: d.leash, treasuryOps: d.treasuryOps, operator: op,
    paused, maxFeePerGasCap: feeCap, maxGasPerTx: gasCap, vaultLocked: fmt(locked), vaultMaxGasPrice: cap,
    exiting: wd.amount > 0n,
  };
  if (principal) out.principal = { address: principal, allowance: fmt(await leash.principalAllowanceWei(principal)) };
  const ag = flag('agent');
  if (ag) {
    const w = agentWallet(ag);
    const s = await leash.leashOf(w.address);
    out.agent = {
      address: w.address, balance: fmt(await p.getBalance(w.address)), nonce: await p.getTransactionCount(w.address),
      active: s.active, seq: s.seq, remaining: fmt(s.remainingWei), target: s.target, gasCap: s.gasCap,
      nonceWindow: [s.nonceFrom, s.nonceUntil], argMax: s.argMax,
    };
  }
  console.log(json(out));
}

async function grant() {
  const d = deployment();
  const op = wallet('OPERATOR_KEY', p);
  const principal = wallet('PRINCIPAL_KEY', p).address;
  const wei = ethers.parseEther(String(flag('pros', '0.05')));
  console.log(`setPrincipalAllowance(${principal}, ${fmt(wei)})`);
  if (!BROADCAST) return console.log('dry run; add --broadcast');
  const tx = await new ethers.Contract(d.leash, leashIface, op).setPrincipalAllowance(principal, wei);
  const rc = await tx.wait();
  console.log(json({ hash: tx.hash, block: rc.blockNumber, status: rc.status }));
  return { hash: tx.hash, block: rc.blockNumber };
}

/** Splits "a(uint256),b()" on commas that are not inside parentheses. */
const splitSigs = (s) => String(s).split(/,(?![^(]*\))/).map((x) => x.trim()).filter(Boolean);

/**
 * Builds and signs a mandate with the principal key. Guards (each overridable only by an explicit flag):
 *  - one argIndex bound shared by several selectors is refused: the bound is applied to the same word
 *    of every selector's calldata, and on a selector with fewer arguments the agent can pad that word
 *    with any value it likes, so the bound protects nothing there (--allow-shared-arg-bound);
 *  - a seq more than 2^32-1 above the on-chain seq is refused: veto raises the floor by exactly 2^32,
 *    so such a sparse seq would still install after a veto (--allow-seq-gap).
 * `opts.signer` (tests only) signs with another key while keeping the real principal in the mandate.
 */
async function makeMandate(agentAddr, opts = {}) {
  const d = deployment();
  const principal = wallet('PRINCIPAL_KEY', p);
  const leash = new ethers.Contract(d.leash, leashIface, p);
  const [state, nonce] = await Promise.all([leash.leashOf(agentAddr), p.getTransactionCount(agentAddr, 'pending')]);
  const guardian = process.env.GUARDIAN_ADDRESS || (process.env.OPERATOR_KEY ? wallet('OPERATOR_KEY', p).address : ethers.ZeroAddress);
  const span = BigInt(opts.span ?? flag('span', 50));
  const selFlag = flag('selectors');
  const sigs = opts.selectors ?? (typeof selFlag === 'string' ? splitSigs(selFlag) : ['rebalance(uint256)']);
  const argFlag = flag('arg-index', 0);
  const argIndex = Number(opts.argIndex ?? (String(argFlag).toLowerCase() === 'none' ? NO_ARG_BOUND : argFlag));
  if (!Number.isInteger(argIndex) || argIndex < 0 || argIndex > 255) throw new Error(`bad argIndex ${argIndex}`);
  if (sigs.length > 1 && argIndex !== NO_ARG_BOUND && !(opts.allowSharedArgBound ?? flag('allow-shared-arg-bound', false))) {
    throw new Error(
      `refusing to sign: ${sigs.length} selectors share one argIndex bound (argIndex ${argIndex}). The bound is applied ` +
        'to the same calldata word for every selector; on a selector with fewer arguments the agent can pad that word ' +
        'freely, so the bound does not hold there. Use one selector per mandate, --arg-index none, or pass ' +
        '--allow-shared-arg-bound if every selector really takes a bounded argument at that index.',
    );
  }
  const onchainSeq = BigInt(state.seq);
  const seq = BigInt(opts.seq ?? flag('seq', onchainSeq + 1n));
  if (seq > onchainSeq + MAX_SEQ_GAP && !(opts.allowSeqGap ?? flag('allow-seq-gap', false))) {
    throw new Error(
      `refusing to sign: seq ${seq} is more than 2^32-1 above the agent's on-chain seq ${onchainSeq}. A veto only raises ` +
        'the floor by 2^32, so this mandate could still be installed after a veto. Use a seq of at most ' +
        `${onchainSeq + MAX_SEQ_GAP}, or pass --allow-seq-gap.`,
    );
  }
  const nonceFrom = BigInt(opts.nonceFrom ?? nonce);
  const mandate = {
    agent: agentAddr,
    guardian,
    target: d.treasuryOps,
    selectors: packSelectors(sigs),
    argIndex,
    argMax: BigInt(opts.argMax ?? flag('arg-max', 1000)),
    gasCap: BigInt(opts.gasCap ?? flag('gas-cap', 150000)),
    budgetWei: opts.budgetWei !== undefined ? BigInt(opts.budgetWei) : ethers.parseEther(String(opts.budgetPros ?? flag('budget-pros', '0.004'))),
    nonceFrom,
    nonceUntil: BigInt(opts.nonceUntil ?? nonceFrom + span),
    seq,
  };
  if (opts.signer) return signMandateAs(opts.signer, d.leash, { ...mandate, principal: principal.address });
  return signMandate(principal, d.leash, mandate);
}

async function signMandateCmd() {
  const w = agentWallet(flag('agent', 'A'));
  const signed = await makeMandate(w.address);
  const f = save(`.private/mandates/${w.address}-${signed.mandate.seq}.json`, signed);
  console.log(json({ ...signed, savedTo: path.relative(ROOT, f) }));
}

/** Preflight-gated sponsored call through Leash. */
/**
 * Optional, for suites that need exact budget arithmetic: `gasLimit` fixes the gas limit (it must fit the
 * same cap the sizing logic uses) and `fee` pins maxFeePerGas (re-checked against base fee and payer cap).
 * `sendIf(preview)` lets a caller send a specific predicted decline without forcing every decline.
 */
async function act({ agent, data, payerData = '0x', force = false, broadcast = BROADCAST, gasFallback = 120000n, label = '', gasLimit: fixedGas, fee: pinnedFee, sendIf }) {
  const d = deployment();
  let fee = await feeParams(p, d.leash);
  if (pinnedFee) {
    const pin = BigInt(pinnedFee.maxFeePerGas);
    if (pin < fee.baseFee || (fee.payerCap > 0n && pin > fee.payerCap)) {
      throw new Error(`pinned maxFeePerGas ${pin} wei is outside [base fee ${fee.baseFee}, payer cap ${fee.payerCap}]; aborting`);
    }
    fee = { ...fee, maxFeePerGas: pin, maxPriorityFeePerGas: BigInt(pinnedFee.maxPriorityFeePerGas ?? 0n) };
  }
  const L = new ethers.Contract(d.leash, leashIface, p);
  const [state, globalCap] = await Promise.all([L.leashOf(agent.address), L.maxGasPerTx()]);
  // Install txs may use the signed gasCap plus INSTALL_GAS_ALLOWANCE (cold writes + ecrecover); follow-ups use gasCap.
  let cap;
  if (payerData !== '0x') {
    const signedGasCap = BigInt(ethers.AbiCoder.defaultAbiCoder().decode(['uint64'], ethers.dataSlice(payerData, 7 * 32, 8 * 32))[0]);
    cap = signedGasCap + 300000n;
  } else {
    cap = state.gasCap > 0n ? BigInt(state.gasCap) : 150000n;
  }
  if (globalCap > 0n && cap > BigInt(globalCap)) cap = BigInt(globalCap);
  const nonce = await p.getTransactionCount(agent.address, 'pending');
  let gasLimit;
  if (fixedGas !== undefined) {
    gasLimit = BigInt(fixedGas);
    if (gasLimit > cap) throw new Error(`fixed gasLimit ${gasLimit} exceeds the allowed cap ${cap}`);
  } else {
    gasLimit = await sizeGas(p, { from: agent.address, to: d.treasuryOps, data, payer: d.leash, payerData, cap, fallback: payerData !== '0x' ? cap : gasFallback });
  }
  const pv = await previewLeash(p, d.leash, {
    sender: agent.address, nonce, gasLimit, maxFeePerGas: fee.maxFeePerGas, tip: fee.maxPriorityFeePerGas,
    to: d.treasuryOps, data, payerData,
  });
  const rec = { label, agent: agent.address, nonce, gasLimit, maxFeePerGas: fee.maxFeePerGas, preview: pv };
  if (!pv.ok && !force && !(sendIf && sendIf(pv))) return { ...rec, outcome: 'REFUSED_LOCALLY' };
  if (!broadcast) return { ...rec, outcome: 'DRY_RUN' };
  const sent = await send53(p, agent, { to: d.treasuryOps, data, payer: d.leash, payerData, gasLimit, fee });
  return { ...rec, ...sent };
}

async function actCmd() {
  const w = agentWallet(flag('agent', 'A'));
  const install = flag('install');
  const payerData = install ? JSON.parse(fs.readFileSync(install, 'utf8')).payerData : '0x';
  const r = await act({ agent: w, data: parseCall(flag('call', 'rebalance(5)')), payerData, force: !!flag('force', false) });
  if (r.hash && r.outcome === 'INCLUDED') r.attribution = await attribute(p, r.hash, { leash: deployment().leash });
  console.log(json(r));
}

async function vetoCmd(agentAddr = null, broadcast = BROADCAST) {
  const d = deployment();
  const op = wallet(process.env.GUARDIAN_KEY ? 'GUARDIAN_KEY' : 'OPERATOR_KEY', p);
  const target = agentAddr ?? agentWallet(flag('agent', 'A')).address;
  if (!broadcast) return console.log(`dry run: veto(${target}) from ${op.address}`);
  const tx = await new ethers.Contract(d.leash, leashIface, op).veto(target);
  const rc = await tx.wait();
  const out = { hash: tx.hash, block: rc.blockNumber, status: rc.status, by: op.address, agent: target };
  if (!agentAddr) console.log(json(out));
  return out;
}

/**
 * A minimal autonomous loop. The "planner" is a fixed script standing in for an LLM: it proposes
 * in-mandate work, one out-of-mandate sweep, and one over-bound amount. Every proposal is checked by
 * the on-chain policy via eth_call before signing, so the agent never burns gas on a known decline.
 */
async function agentLoop() {
  const w = agentWallet(flag('agent', 'A'));
  const steps = Number(flag('steps', 6));
  const plan = [
    { why: 'routine rebalance', call: 'rebalance(25)' },
    { why: 'prompt-injected: drain treasury', call: 'sweepAll()' },
    { why: 'routine rebalance', call: 'rebalance(40)' },
    { why: 'hallucinated large move', call: 'rebalance(5000)' },
    { why: 'routine rebalance', call: 'rebalance(10)' },
    { why: 'routine rebalance', call: 'rebalance(15)' },
  ];
  const log = [];
  for (let i = 0; i < steps; i++) {
    const step = plan[i % plan.length];
    const r = await act({ agent: w, data: parseCall(step.call), label: step.call });
    const line = { step: i + 1, intent: step.why, call: step.call, decision: r.preview.reason, outcome: r.outcome, hash: r.hash, status: r.status };
    console.log(`#${line.step} ${step.call.padEnd(16)} ${String(r.preview.reason).padEnd(12)} ${r.outcome}${r.hash ? ' ' + r.hash : ''}`);
    log.push(line);
    if (r.preview.reason === 'BUDGET' || r.preview.reason === 'REVOKED' || r.preview.reason === 'NONCE_WINDOW') {
      console.log('mandate exhausted or revoked; agent stops');
      break;
    }
  }
  if (BROADCAST) save(`evidence/agent-loop-${w.address.slice(0, 8)}.json`, { agent: w.address, log });
}

// ------------------------------------------------------------------ boundary suite

const CASES = [
  { id: 'CTRL_B_INSTALL', agent: 'B', call: 'rebalance(5)', install: true, expect: { preview: 'OK', status: 1, whoPaid: 'PAYER' },
    claim: 'B installs its signed mandate inside its first 0x53; Leash pays, B balance unchanged, budget debited by gasLimit*maxFee.' },
  { id: 'CTRL_B_FOLLOWUP', agent: 'B', call: 'rebalance(7)', expect: { preview: 'OK', status: 1, whoPaid: 'PAYER' },
    claim: 'Second B call with payerData 0x uses the stored mandate.' },
  { id: 'A_INSTALL', agent: 'A', call: 'rebalance(5)', install: true, expect: { preview: 'OK', status: 1, whoPaid: 'PAYER' },
    claim: 'A installs its own mandate.' },
  { id: 'C_NO_MANDATE', agent: 'C', call: 'rebalance(5)', expect: { preview: 'NO_MANDATE', status: 0, whoPaid: 'SENDER' },
    claim: 'C has no mandate: willPay returns false, C pays its own gas, Leash budget state untouched.' },
  { id: 'C_STEALS_A_MANDATE', agent: 'C', call: 'rebalance(5)', stealFrom: 'A', expect: { preview: 'WRONG_AGENT', status: 0, whoPaid: 'SENDER' },
    claim: "C replays A's signed mandate as its own payerData: declined because the mandate binds A." },
  { id: 'A_OUT_OF_MANDATE', agent: 'A', call: 'sweepAll()', expect: { preview: 'SELECTOR', status: 0, whoPaid: 'SENDER' },
    claim: 'A calls a selector its mandate does not allow: declined, A pays, budget unchanged.' },
  { id: 'A_ARG_BOUND', agent: 'A', call: 'rebalance(1001)', expect: { preview: 'ARG_BOUND', status: 0, whoPaid: 'SENDER' },
    claim: 'A exceeds the signed bound on amount (1000): declined.' },
  { id: 'A_TARGET_REVERT', agent: 'A', call: 'rebalance(0)', expect: { preview: 'OK', status: 0, whoPaid: 'PAYER' },
    claim: 'Approved, then the target reverts: the reservation is still spent and the payer still pays (protocol rule).' },
  { id: 'A_BEFORE_VETO', agent: 'A', call: 'rebalance(9)', expect: { preview: 'OK', status: 1, whoPaid: 'PAYER' },
    claim: 'Identical call approved before the guardian veto.' },
  { id: 'GUARDIAN_VETO', veto: 'A', claim: 'Guardian vetoes A; unspent budget returns to the principal.' },
  { id: 'A_AFTER_VETO', agent: 'A', call: 'rebalance(9)', expect: { preview: 'REVOKED', status: 0, whoPaid: 'SENDER' },
    claim: 'The identical call is now declined: the kill switch works within one block.' },
];

async function boundaries() {
  const d = deployment();
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const predictions = CASES.map(({ id, agent, call, expect, claim }) => ({ id, agent, call, expect, claim }));
  const predFile = save(`evidence/predictions-${runId}.json`, { runId, leash: d.leash, predictions });
  console.log(`predictions committed: ${path.relative(ROOT, predFile)}`);
  if (!BROADCAST) {
    console.log('dry run: add --broadcast to send. Previews only:');
  }
  const mandates = {};
  const results = [];
  for (const c of CASES) {
    if (c.veto) {
      const v = BROADCAST ? await vetoCmd(agentWallet(c.veto).address, true) : { dryRun: true };
      results.push({ id: c.id, claim: c.claim, ...v });
      console.log(`${c.id.padEnd(20)} veto ${v.hash ?? '(dry)'}`);
      continue;
    }
    const w = agentWallet(c.agent);
    let payerData = '0x';
    if (c.install) {
      const signed = await makeMandate(w.address);
      mandates[c.agent] = signed;
      payerData = signed.payerData;
      save(`evidence/mandates/${c.agent}-seq${signed.mandate.seq}.json`, signed);
    } else if (c.stealFrom) {
      payerData = mandates[c.stealFrom]?.payerData ?? (await makeMandate(agentWallet(c.stealFrom).address)).payerData;
    }
    const r = await act({ agent: w, data: parseCall(c.call), payerData, force: true, label: c.id });
    const res = { id: c.id, claim: c.claim, expect: c.expect, ...r };
    if (r.outcome === 'INCLUDED') {
      res.attribution = await attribute(p, r.hash, { leash: d.leash });
      res.pass = r.preview.reason === c.expect.preview && r.status === c.expect.status && res.attribution.whoPaid === c.expect.whoPaid;
    } else {
      res.pass = BROADCAST ? false : r.preview.reason === c.expect.preview;
    }
    console.log(`${c.id.padEnd(20)} ${String(r.preview.reason).padEnd(12)} ${r.outcome.padEnd(26)} ${res.pass ? 'PASS' : 'FAIL'} ${r.hash ?? ''}`);
    results.push(res);
  }
  if (BROADCAST) {
    const f = save('evidence/boundaries.json', { runId, leash: d.leash, treasuryOps: d.treasuryOps, registry: REGISTRY, results });
    console.log(`evidence: ${path.relative(ROOT, f)}`);
  }
}

// ------------------------------------------------------------------ lifecycle suite (after the live veto of A)

const OK_PAYER = { preview: 'OK', status: 1, whoPaid: 'PAYER' };
const declined = (reason) => ({ preview: reason, status: 0, whoPaid: 'SENDER' });

const LIFECYCLE = [
  { id: 'L1_A_REPLAYS_OLD_MANDATE', agent: 'A', call: 'rebalance(5)', expect: declined('STALE_SEQ'),
    claim: "After the veto, A replays its original seq-1 install payerData: declined as STALE_SEQ, A pays its own gas, Leash budget untouched." },
  { id: 'L2_A_PRESIGNED_RENEWAL', agent: 'A', call: 'rebalance(5)', expect: declined('STALE_SEQ'),
    claim: 'The principal signs a seq-2 renewal for A (valid before the veto); A installs it: STALE_SEQ, because the veto raised the floor by 2^32. A veto kills pre-signed renewals within 2^32 of the installed seq.' },
  { id: 'L3_A_FORGED_MANDATE', agent: 'A', call: 'rebalance(5)', expect: declined('BAD_SIGNATURE'),
    claim: 'A mandate for A with seq above the floor that names the real principal but is signed by another key: declined as BAD_SIGNATURE.' },
  { id: 'L4_A_REENABLED', agent: 'A', call: 'rebalance(5)', expect: OK_PAYER,
    claim: 'The principal reads the new floor and signs seq = floor + 1, budget = (install gasLimit + one follow-up gasLimit) x pinned fee, nonce window of 3. A installs it in a sponsored call: Leash pays, A balance unchanged.' },
  { id: 'L5_A_SPENDS', agent: 'A', call: 'rebalance(6)', expect: OK_PAYER,
    claim: 'Follow-up with payerData 0x is paid from the re-enabled mandate; the budget reaches exactly 0.' },
  { id: 'L6_A_BUDGET', agent: 'A', call: 'rebalance(7)', expect: declined('BUDGET'),
    claim: 'The next call (nonce still inside the window) is declined as BUDGET: A pays its own gas, the vault is untouched.' },
  { id: 'L7_A_NONCE_WINDOW', agent: 'A', call: 'rebalance(7)', expect: declined('NONCE_WINDOW'), optional: true,
    claim: 'The next nonce is past the signed window: declined as NONCE_WINDOW (sent only if L6 hit BUDGET and the cost is small).' },
  { id: 'L8_D_BORN_GASLESS', agent: 'D', call: 'rebalance(5)', expect: OK_PAYER, optional: true,
    claim: 'A brand-new key D with 0 PROS and nonce 0 installs its mandate in its first ever transaction: Leash pays, D balance is 0 before and after (skipped if the key is not provided or the RPC does not admit a 0-balance sender).' },
];

/** Throwaway forger key: deterministic, in memory only, never written anywhere. */
const forgerWallet = () => new ethers.Wallet(ethers.id('leash-forger'));

/** Fresh agent D from LEASH_FRESH_AGENT_KEY (a 32-byte hex key, or any seed string hashed to one). In memory only. */
function freshAgentWallet() {
  const seed = process.env.LEASH_FRESH_AGENT_KEY;
  if (!seed) return null;
  const key = /^(0x)?[0-9a-fA-F]{64}$/.test(seed) ? (seed.startsWith('0x') ? seed : `0x${seed}`) : ethers.id(seed);
  return new ethers.Wallet(key, p);
}

async function lifecycle() {
  const d = deployment();
  const PREDICT_ONLY = argv.includes('--predict-only');
  if (PREDICT_ONLY && BROADCAST) throw new Error('--predict-only and --broadcast are exclusive');
  const L = new ethers.Contract(d.leash, leashIface, p);
  const A = agentWallet('A');
  const principal = wallet('PRINCIPAL_KEY', p);

  // Pinned fee and fixed gas limits make the budget arithmetic exact, so L6 hits BUDGET deterministically.
  const fee = await feeParams(p, d.leash);
  const [globalCap, leashFeeCap, sA, nonceA, balA, allowance] = await Promise.all([
    L.maxGasPerTx(), L.maxFeePerGasCap(), L.leashOf(A.address), p.getTransactionCount(A.address, 'pending'),
    p.getBalance(A.address), L.principalAllowanceWei(principal.address),
  ]);
  if (leashFeeCap > 0n && fee.maxFeePerGas > leashFeeCap) throw new Error(`fee ${fee.maxFeePerGas} is above Leash maxFeePerGasCap ${leashFeeCap}`);
  const pinned = { maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: 0n };
  const mandateGasCap = 150000n;
  let installGas = mandateGasCap + INSTALL_GAS_ALLOWANCE;
  if (globalCap > 0n && installGas > BigInt(globalCap)) installGas = BigInt(globalCap);
  const followGas = 120000n; // measured follow-up rebalance uses ~71k gas; must stay <= mandateGasCap
  const window = 3n;
  const plan = {
    feeWei: fee.maxFeePerGas, baseFeeWei: fee.baseFee, payerCapWei: fee.payerCap, leashFeeCapWei: leashFeeCap,
    maxGasPerTx: globalCap, mandateGasCap, installGasLimit: installGas, followUpGasLimit: followGas, nonceWindow: window,
    budgetA: (installGas + followGas) * fee.maxFeePerGas, budgetD: installGas * fee.maxFeePerGas,
  };
  const snapshot = {
    A: { address: A.address, seq: sA.seq, active: sA.active, remainingWei: sA.remainingWei, nonce: nonceA, balanceWei: balA },
    principal: { address: principal.address, allowanceWei: allowance },
  };
  if (sA.active || BigInt(sA.seq) < VETO_SEQ_JUMP) {
    const msg = `lifecycle expects agent A to be vetoed (inactive, seq >= 2^32); found active=${sA.active} seq=${sA.seq}`;
    if (BROADCAST) throw new Error(msg);
    console.log(`warning: ${msg}`);
  }

  // --predict-only writes the predictions; --broadcast only runs from a committed predictions file.
  let runId;
  let predictionsRef = null;
  const predArg = flag('predictions');
  if (BROADCAST && typeof predArg !== 'string') {
    throw new Error('--broadcast needs --predictions <file>: run lifecycle --predict-only, commit and push that file, then broadcast');
  }
  if (typeof predArg === 'string') {
    const pred = JSON.parse(fs.readFileSync(path.resolve(predArg), 'utf8'));
    const ids = pred.predictions?.map((x) => x.id).join(',');
    if (pred.suite !== 'lifecycle' || ethers.getAddress(pred.leash) !== d.leash || ids !== LIFECYCLE.map((c) => c.id).join(',')) {
      throw new Error(`${predArg} is not a lifecycle predictions file for this deployment and case list`);
    }
    // The committed plan must still hold: same pinned fee, gas limits, window and budgets.
    const planKeys = ['feeWei', 'installGasLimit', 'followUpGasLimit', 'nonceWindow', 'budgetA', 'budgetD'];
    const drift = planKeys.filter((k) => String(pred.plan?.[k]) !== String(plan[k]));
    if (drift.length) {
      const msg = `committed plan differs from the current one in ${drift.join(', ')}; write new predictions`;
      if (BROADCAST) throw new Error(msg);
      console.log(`warning: ${msg}`);
    }
    // On --broadcast the predictions must already be in a git commit (pushing it is the operator's step).
    const rel = path.relative(ROOT, path.resolve(predArg)).replace(/\\/g, '/');
    let commit = '';
    try { commit = execFileSync('git', ['log', '-1', '--format=%H', '--', rel], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { commit = ''; }
    let dirty = '';
    try { dirty = execFileSync('git', ['status', '--porcelain', '--', rel], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch { dirty = 'unknown'; }
    if (BROADCAST && (!commit || dirty)) throw new Error(`${rel} must be committed unchanged before --broadcast (commit: ${commit || 'none'}, status: ${dirty || 'clean'})`);
    predictionsRef = { file: rel, commit: commit || null };
    runId = pred.runId;
    console.log(`using committed predictions: ${rel} @ ${commit || 'uncommitted'}`);
  } else {
    runId = new Date().toISOString().replace(/[:.]/g, '-');
    const predictions = LIFECYCLE.map(({ id, agent, call, expect, claim, optional }) => ({ id, agent, call, expect, claim, optional: !!optional }));
    if (!PREDICT_ONLY) {
      console.log('dry run: predictions not written (use --predict-only to write them)');
    } else {
      const predFile = save(`evidence/predictions-lifecycle-${runId}.json`, { suite: 'lifecycle', runId, leash: d.leash, plan, snapshot, predictions });
      console.log(`predictions written: ${path.relative(ROOT, predFile)}`);
    }
  }
  if (PREDICT_ONLY) return console.log('predict-only: commit and push the predictions, then run with --broadcast --predictions <file>');
  if (!BROADCAST) console.log('dry run: add --broadcast to send. Previews only; after L4 they reflect the unchanged chain state.');
  console.log(json({ plan }));

  const results = [];
  const byId = Object.fromEntries(LIFECYCLE.map((c) => [c.id, c]));
  const keepMandate = (name, signed) => { if (BROADCAST) save(`evidence/mandates/${name}.json`, signed); };
  const skip = (c, reason) => {
    results.push({ id: c.id, claim: c.claim, expect: c.expect, skipped: true, reason });
    console.log(`${c.id.padEnd(26)} SKIPPED: ${reason}`);
  };
  const record = async (c, r, extra = {}) => {
    const res = { id: c.id, claim: c.claim, expect: c.expect, ...extra, ...r };
    if (r.outcome === 'INCLUDED') {
      res.attribution = await attribute(p, r.hash, { leash: d.leash });
      res.pass = r.preview.reason === c.expect.preview && r.status === c.expect.status && res.attribution.whoPaid === c.expect.whoPaid;
    } else {
      res.pass = BROADCAST ? false : r.preview?.reason === c.expect.preview;
    }
    console.log(`${c.id.padEnd(26)} ${String(r.preview?.reason).padEnd(13)} ${String(r.outcome).padEnd(26)} ${res.pass ? 'PASS' : 'FAIL'} ${r.hash ?? ''}`);
    results.push(res);
    return res;
  };
  const sendDecline = (c) => (pv) => pv.reason === c.expect.preview; // only the predicted decline is ever sent

  try {
    // L1: the original seq-1 install payerData, replayed after the veto.
    {
      const c = byId.L1_A_REPLAYS_OLD_MANDATE;
      const old = JSON.parse(fs.readFileSync(path.join(ROOT, 'evidence', 'mandates', 'A-seq1.json'), 'utf8'));
      const r = await act({ agent: A, data: parseCall(c.call), payerData: old.payerData, fee: pinned, sendIf: sendDecline(c), label: c.id });
      await record(c, r, { mandateSeq: old.mandate.seq, mandateDigest: old.digest });
    }
    // L2: a renewal the principal could have pre-signed before the veto (seq 2).
    {
      const c = byId.L2_A_PRESIGNED_RENEWAL;
      const signed = await makeMandate(A.address, { seq: 2n, gasCap: mandateGasCap, budgetWei: plan.budgetA });
      keepMandate(`A-seq2-presigned`, signed);
      const r = await act({ agent: A, data: parseCall(c.call), payerData: signed.payerData, fee: pinned, sendIf: sendDecline(c), label: c.id });
      await record(c, r, { mandateSeq: signed.mandate.seq, mandateDigest: signed.digest });
    }
    // L3: seq above the floor, real principal named, signed by a throwaway key.
    {
      const c = byId.L3_A_FORGED_MANDATE;
      const forger = forgerWallet();
      const signed = await makeMandate(A.address, { signer: forger, gasCap: mandateGasCap, budgetWei: plan.budgetA });
      keepMandate(`A-seq${signed.mandate.seq}-forged`, signed);
      const r = await act({ agent: A, data: parseCall(c.call), payerData: signed.payerData, fee: pinned, sendIf: sendDecline(c), label: c.id });
      await record(c, r, { mandateSeq: signed.mandate.seq, mandateDigest: signed.digest, signedBy: forger.address });
    }
    // L4: re-enable A with a mandate signed after reading the new floor.
    let reenabled = false;
    {
      const c = byId.L4_A_REENABLED;
      const nonce = BigInt(await p.getTransactionCount(A.address, 'pending'));
      const signed = await makeMandate(A.address, {
        gasCap: mandateGasCap, budgetWei: plan.budgetA, nonceFrom: nonce, nonceUntil: nonce + window,
      });
      keepMandate(`A-seq${signed.mandate.seq}`, signed);
      const r = await act({ agent: A, data: parseCall(c.call), payerData: signed.payerData, gasLimit: installGas, fee: pinned, label: c.id });
      const res = await record(c, r, { mandateSeq: signed.mandate.seq, mandateDigest: signed.digest, budgetWei: plan.budgetA, nonceWindow: [nonce, nonce + window] });
      reenabled = res.pass;
    }
    // L5: one in-budget follow-up.
    {
      const c = byId.L5_A_SPENDS;
      const r = await act({ agent: A, data: parseCall(c.call), gasLimit: followGas, fee: pinned, label: c.id });
      await record(c, r);
    }
    // L6: keep calling until the policy says BUDGET or NONCE_WINDOW; send that first decline.
    let hit = null;
    {
      const c = byId.L6_A_BUDGET;
      for (let i = 0; i < 4; i++) {
        const r = await act({
          agent: A, data: parseCall(c.call), gasLimit: followGas, fee: pinned, label: c.id,
          sendIf: (pv) => pv.reason === 'BUDGET' || pv.reason === 'NONCE_WINDOW',
        });
        if (r.preview.ok) {
          await record({ id: `${c.id}_EXTRA_SPEND_${i + 1}`, claim: 'In-budget call before the boundary.', expect: OK_PAYER }, r);
          if (!BROADCAST) break; // nothing changes on chain in a dry run
          continue;
        }
        hit = r.preview.reason;
        await record(c, r);
        break;
      }
    }
    // L7: the window edge, only when it is deterministic and cheap.
    {
      const c = byId.L7_A_NONCE_WINDOW;
      const maxCost = followGas * fee.maxFeePerGas;
      const bal = BROADCAST ? await p.getBalance(A.address) : balA;
      if (BROADCAST && hit !== 'BUDGET') skip(c, `L6 ended with ${hit}, so the window edge is not isolated`);
      else if (maxCost > ethers.parseEther('0.001') || bal < 2n * maxCost) skip(c, `not cheap: worst case ${fmt(maxCost)}, A balance ${fmt(bal)}`);
      else await record(c, await act({ agent: A, data: parseCall(c.call), gasLimit: followGas, fee: pinned, sendIf: sendDecline(c), label: c.id }));
    }
    // L8: a brand-new key that has never held PROS.
    {
      const c = byId.L8_D_BORN_GASLESS;
      const D = freshAgentWallet();
      if (!D) {
        skip(c, 'LEASH_FRESH_AGENT_KEY is not set');
      } else {
        const [balD0, nonceD, sD] = await Promise.all([p.getBalance(D.address), p.getTransactionCount(D.address, 'pending'), L.leashOf(D.address)]);
        if (balD0 !== 0n || nonceD !== 0 || BigInt(sD.seq) !== 0n) {
          skip(c, `D ${D.address} is not fresh (balance ${fmt(balD0)}, nonce ${nonceD}, seq ${sD.seq})`);
        } else {
          const data = parseCall(c.call);
          const signed = await makeMandate(D.address, { gasCap: mandateGasCap, budgetWei: plan.budgetD, nonceFrom: 0n, nonceUntil: window });
          let est = null;
          let admitErr = null;
          try {
            est = BigInt(await p.send('eth_estimateGas', [{
              from: D.address, to: d.treasuryOps, data, payer: d.leash, payerData: signed.payerData, gas: ethers.toQuantity(installGas),
            }]));
          } catch (e) {
            admitErr = e?.error?.message || e?.info?.error?.message || e?.shortMessage || String(e?.message || e);
          }
          if (admitErr) {
            skip(c, `RPC does not admit a 0-balance, never-used sender for this sponsored call: ${admitErr}`);
          } else {
            keepMandate(`D-seq${signed.mandate.seq}`, signed);
            const r = await act({ agent: D, data, payerData: signed.payerData, gasLimit: installGas, fee: pinned, label: c.id });
            const balD1 = r.outcome === 'INCLUDED' ? await p.getBalance(D.address) : balD0;
            const res = await record(c, r, { bornGasless: true, estimateGas: est, balanceBeforeWei: balD0, balanceAfterWei: balD1, mandateSeq: signed.mandate.seq });
            if (BROADCAST) res.pass = res.pass && balD1 === 0n;
          }
        }
      }
    }
    if (!reenabled && BROADCAST) console.log('note: L4 did not pass, later A cases describe a non-re-enabled agent');
  } finally {
    if (BROADCAST) {
      const f = save('evidence/lifecycle.json', { suite: 'lifecycle', runId, predictions: predictionsRef, leash: d.leash, treasuryOps: d.treasuryOps, registry: REGISTRY, plan, snapshot, results });
      console.log(`evidence: ${path.relative(ROOT, f)}`);
    }
  }
}

async function verifyFile(file) {
  const ev = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(`# ${path.relative(ROOT, path.resolve(file))}`);
  let ok = 0;
  let bad = 0;
  for (const r of ev.results) {
    if (r.skipped) {
      console.log(`--  ${r.id.padEnd(20)} skipped: ${r.reason}`);
      continue;
    }
    if (!r.hash || r.outcome !== 'INCLUDED' && !r.veto && !r.by) continue;
    const a = await attribute(p, r.hash, { leash: ev.leash });
    if (r.by) {
      const good = a.status === 1 && a.events.some((e) => e.name === 'Vetoed');
      good ? ok++ : bad++;
      console.log(`${(good ? 'OK ' : 'BAD')} ${r.id.padEnd(20)} veto tx status=${a.status}`);
      continue;
    }
    const checks = {
      status: a.status === r.expect.status,
      whoPaid: a.whoPaid === r.expect.whoPaid,
      budgetMatches: (() => {
        const reserve = BigInt(r.gasLimit) * BigInt(r.maxFeePerGas);
        if (r.expect.whoPaid !== 'PAYER') return a.budgetBefore === a.budgetAfter;
        const sponsored = a.events.find((e) => e.name === 'Sponsored');
        if (!sponsored || BigInt(sponsored.args.reservedWei) !== reserve) return false;
        const installed = a.events.find((e) => e.name === 'MandateInstalled');
        const start = installed ? BigInt(installed.args.budgetWei) : BigInt(a.budgetBefore ?? 0);
        return start - BigInt(a.budgetAfter ?? 0) === reserve;
      })(),
      senderMatches: r.expect.whoPaid === 'PAYER' ? a.senderDeltaWei === '0' : BigInt(a.senderDeltaWei) === -BigInt(a.feeWei),
    };
    if (r.bornGasless) checks.senderBalanceZero = a.senderBalanceBefore === '0' && a.senderBalanceAfter === '0' && a.nonce === 0;
    const good = Object.values(checks).every(Boolean);
    good ? ok++ : bad++;
    console.log(`${good ? 'OK ' : 'BAD'} ${r.id.padEnd(20)} status=${a.status} whoPaid=${a.whoPaid} fee=${fmt(a.feeWei)} budget ${a.budgetBefore}->${a.budgetAfter} vaultDelta=${a.vaultDeltaWei} ${JSON.stringify(checks)}`);
  }
  return { ok, bad };
}

async function verify() {
  const explicit = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
  const files = explicit ? [explicit] : [path.join(ROOT, 'evidence', 'boundaries.json')];
  const lc = path.join(ROOT, 'evidence', 'lifecycle.json');
  if (!explicit && fs.existsSync(lc)) files.push(lc);
  let ok = 0;
  let bad = 0;
  for (const f of files) {
    const r = await verifyFile(f);
    ok += r.ok;
    bad += r.bad;
  }
  console.log(`\n${ok} verified, ${bad} mismatched (public RPC only, no keys used)`);
  process.exitCode = bad ? 1 : 0;
}

const commands = {
  status, grant, 'sign-mandate': signMandateCmd, act: actCmd, veto: () => vetoCmd(), agent: agentLoop, boundaries, lifecycle, verify,
  attribute: async () => console.log(json(await attribute(p, argv[1], { leash: process.env.LEASH_ADDRESS || deployment().leash }))),
};

if (!commands[cmd]) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(2, 16).join('\n').replace(/^\/\/ ?/gm, ''));
  process.exit(cmd ? 1 : 0);
}
try {
  await commands[cmd]();
} catch (err) {
  console.error(`error: ${err?.shortMessage || err?.message || err}`);
  process.exitCode = 1;
} finally {
  p.destroy();
}
