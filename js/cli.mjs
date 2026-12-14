#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Leash CLI. Commands are read-only or dry-run unless --broadcast is passed.
//
//   status [--agent A]                      config, vault, allowance, agent state
//   grant --pros 0.05                       operator: give the principal a gas allowance
//   sign-mandate --agent A [--budget-pros 0.004 --gas-cap 150000 --arg-max 1000 --span 50 --seq N]
//   act --agent A --call "rebalance(5)" [--install file] [--force] [--broadcast]
//   veto --agent A [--broadcast]            guardian/operator kill switch
//   agent --agent A [--steps 6] [--broadcast]   preflight-gated agent loop
//   boundaries [--broadcast]                full boundary suite, predictions committed first
//   attribute <txHash>                      keyless fee attribution for one tx
//   verify [evidence/boundaries.json]       keyless re-derivation of every recorded claim

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  ROOT, NO_ARG_BOUND, REGISTRY, leashIface, registryIface, opsIface, loadEnv, deployment, provider, wallet,
  packSelectors, signMandate, previewLeash, feeParams, sizeGas, send53, attribute, fmt, json,
} from './lib.mjs';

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

async function makeMandate(agentAddr, opts = {}) {
  const d = deployment();
  const principal = wallet('PRINCIPAL_KEY', p);
  const leash = new ethers.Contract(d.leash, leashIface, p);
  const [state, nonce] = await Promise.all([leash.leashOf(agentAddr), p.getTransactionCount(agentAddr, 'pending')]);
  const guardian = process.env.GUARDIAN_ADDRESS || (process.env.OPERATOR_KEY ? wallet('OPERATOR_KEY', p).address : ethers.ZeroAddress);
  const span = BigInt(opts.span ?? flag('span', 50));
  const mandate = {
    agent: agentAddr,
    guardian,
    target: d.treasuryOps,
    selectors: packSelectors(opts.selectors ?? ['rebalance(uint256)']),
    argIndex: Number(opts.argIndex ?? 0),
    argMax: BigInt(opts.argMax ?? flag('arg-max', 1000)),
    gasCap: BigInt(opts.gasCap ?? flag('gas-cap', 150000)),
    budgetWei: ethers.parseEther(String(opts.budgetPros ?? flag('budget-pros', '0.004'))),
    nonceFrom: BigInt(nonce),
    nonceUntil: BigInt(nonce) + span,
    seq: BigInt(opts.seq ?? flag('seq', Number(state.seq) + 1)),
  };
  return signMandate(principal, d.leash, mandate);
}

async function signMandateCmd() {
  const w = agentWallet(flag('agent', 'A'));
  const signed = await makeMandate(w.address);
  const f = save(`.private/mandates/${w.address}-${signed.mandate.seq}.json`, signed);
  console.log(json({ ...signed, savedTo: path.relative(ROOT, f) }));
}

/** Preflight-gated sponsored call through Leash. */
async function act({ agent, data, payerData = '0x', force = false, broadcast = BROADCAST, gasFallback = 120000n, label = '' }) {
  const d = deployment();
  const fee = await feeParams(p, d.leash);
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
  const gasLimit = await sizeGas(p, { from: agent.address, to: d.treasuryOps, data, payer: d.leash, payerData, cap, fallback: payerData !== '0x' ? cap : gasFallback });
  const pv = await previewLeash(p, d.leash, {
    sender: agent.address, nonce, gasLimit, maxFeePerGas: fee.maxFeePerGas, tip: fee.maxPriorityFeePerGas,
    to: d.treasuryOps, data, payerData,
  });
  const rec = { label, agent: agent.address, nonce, gasLimit, maxFeePerGas: fee.maxFeePerGas, preview: pv };
  if (!pv.ok && !force) return { ...rec, outcome: 'REFUSED_LOCALLY' };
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

async function verify() {
  const file = argv[1] && !argv[1].startsWith('--') ? argv[1] : path.join(ROOT, 'evidence', 'boundaries.json');
  const ev = JSON.parse(fs.readFileSync(file, 'utf8'));
  let ok = 0;
  let bad = 0;
  for (const r of ev.results) {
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
    const good = Object.values(checks).every(Boolean);
    good ? ok++ : bad++;
    console.log(`${good ? 'OK ' : 'BAD'} ${r.id.padEnd(20)} status=${a.status} whoPaid=${a.whoPaid} fee=${fmt(a.feeWei)} budget ${a.budgetBefore}->${a.budgetAfter} vaultDelta=${a.vaultDeltaWei} ${JSON.stringify(checks)}`);
  }
  console.log(`\n${ok} verified, ${bad} mismatched (public RPC only, no keys used)`);
  process.exitCode = bad ? 1 : 0;
}

const commands = {
  status, grant, 'sign-mandate': signMandateCmd, act: actCmd, veto: () => vetoCmd(), agent: agentLoop, boundaries, verify,
  attribute: async () => console.log(json(await attribute(p, argv[1], { leash: process.env.LEASH_ADDRESS || deployment().leash }))),
};

if (!commands[cmd]) {
  console.log(fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(2, 14).join('\n').replace(/^\/\/ ?/gm, ''));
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
