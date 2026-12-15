// SPDX-License-Identifier: Apache-2.0
// Guardian watchdog for Leash. Read-only and dry run unless --broadcast is passed.
//
// It scans Leash logs, fetches each enclosing receipt, keeps per-agent counters for the
// current mandate (consecutive sponsored reverts, wei reserved and spent per block window,
// sponsored calls per window) and checks them against js/watch-policy.json. When a rule trips
// for an agent whose mandate is still active, it prints the decision; with --broadcast it
// calls veto(agent) from GUARDIAN_KEY (or OPERATOR_KEY) through the shared wallet() helper.
//
// Only events whose enclosing transaction is type 0x53 count as sponsored activity. Sponsored
// or MandateInstalled events emitted by a plain transaction (a direct willPay call) are listed
// separately under nonSponsoredEvents and never feed the counters (a successful direct install
// still starts a new mandate epoch, because it really changes the agent's mandate).
//
//   node js/watch.mjs [--once | --follow] [--from N] [--to N] [--agent 0x..] [--policy file]
//                     [--chunk N] [--interval S] [--save] [--out file] [--broadcast]
//
//   --once      scan the range and exit (default)
//   --follow    keep polling for new blocks every --interval seconds (default from the policy)
//   --from/--to block range; --from defaults to latest - defaultLookbackBlocks, --to to latest
//   --save      write evidence/watch-<runId>.json (always written with --broadcast)
//   --out       write the evidence file to this path instead

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { ROOT, leashIface, loadEnv, deployment, provider, wallet, json } from './lib.mjs';

const argv = process.argv.slice(2);
const opt = (name, def = null) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error(`--${name} needs a value`);
  return v;
};
const BROADCAST = argv.includes('--broadcast');
const FOLLOW = argv.includes('--follow');
const SAVE = BROADCAST || argv.includes('--save') || opt('out') !== null;

const EVENT_NAMES = ['Sponsored', 'MandateInstalled', 'Vetoed'];
const TOPICS = EVENT_NAMES.map((n) => leashIface.getEvent(n).topicHash);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ policy

function loadPolicy(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const big = (v) => (v === null || v === undefined ? null : BigInt(v));
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const norm = (o) => ({
    maxConsecutiveReverts: num(o.maxConsecutiveReverts),
    windowBlocks: num(o.windowBlocks) ?? 1000,
    maxSpendWeiPerWindow: big(o.maxSpendWeiPerWindow),
    maxReservedWeiPerWindow: big(o.maxReservedWeiPerWindow),
    maxCallsPerWindow: num(o.maxCallsPerWindow),
  });
  const base = norm(raw);
  const overrides = {};
  for (const [addr, o] of Object.entries(raw.agents ?? {})) {
    overrides[ethers.getAddress(addr)] = norm({ ...raw, ...o });
  }
  const labels = {};
  for (const [addr, l] of Object.entries(raw.labels ?? {})) labels[ethers.getAddress(addr)] = String(l);
  return {
    base, overrides, labels,
    chunkBlocks: num(raw.chunkBlocks) ?? 1000,
    defaultLookbackBlocks: num(raw.defaultLookbackBlocks) ?? 2000,
    followIntervalSeconds: num(raw.followIntervalSeconds) ?? 10,
    forAgent(a) { return this.overrides[a] ?? this.base; },
  };
}

// ------------------------------------------------------------------ rpc with backoff

let rpcCalls = 0;
async function rpc(p, method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      rpcCalls++;
      return await p.send(method, params);
    } catch (err) {
      const msg = String(err?.error?.message || err?.info?.error?.message || err?.shortMessage || err?.message || err);
      const transient = /429|rate|limit exceeded|too many|timeout|ECONNRESET|socket|502|503|504/i.test(msg);
      if (!transient || attempt >= 4) throw err;
      await sleep(2000 * 2 ** attempt);
    }
  }
}

async function getLogsChunked(p, leash, from, to, chunk) {
  const out = [];
  let start = from;
  let size = chunk;
  while (start <= to) {
    const end = Math.min(to, start + size - 1);
    try {
      const logs = await rpc(p, 'eth_getLogs', [{
        address: leash, fromBlock: ethers.toQuantity(start), toBlock: ethers.toQuantity(end), topics: [TOPICS],
      }]);
      out.push(...logs);
      start = end + 1;
    } catch (err) {
      if (size <= 50) throw err;
      size = Math.floor(size / 2); // range too wide for this node: retry with a smaller chunk
    }
  }
  return out;
}

// ------------------------------------------------------------------ state

function newState() {
  return { agents: new Map(), nonSponsoredEvents: [], vetoes: [], receipts: new Map(), scanned: null };
}

function agentRec(state, policy, addr) {
  if (!state.agents.has(addr)) {
    state.agents.set(addr, {
      agent: addr, label: policy.labels[addr] ?? null,
      epoch: null,              // last MandateInstalled seen in the scan
      calls: [],                // sponsored 0x53 calls in the current epoch
      history: { calls: 0, reverts: 0, reservedWei: 0n, spentWei: 0n, revertTxs: [] },
      vetoedInScan: [],
      senderMismatch: 0,
    });
  }
  return state.agents.get(addr);
}

async function receiptOf(p, state, hash) {
  if (!state.receipts.has(hash)) state.receipts.set(hash, await rpc(p, 'eth_getTransactionReceipt', [hash]));
  return state.receipts.get(hash);
}

const is53 = (rc) => rc?.type !== undefined && rc?.type !== null && BigInt(rc.type) === 0x53n;

async function ingest(p, state, policy, logs, agentFilter) {
  logs.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
  for (const log of logs) {
    let ev;
    try { ev = leashIface.parseLog(log); } catch { continue; }
    if (!ev) continue;
    const agent = ethers.getAddress(ev.args.agent);
    if (agentFilter && agent !== agentFilter) continue;
    const hash = log.transactionHash;
    const block = Number(BigInt(log.blockNumber));
    const rc = await receiptOf(p, state, hash);
    const sponsored = is53(rc);
    const status = rc ? Number(BigInt(rc.status)) : null;
    const from = rc ? ethers.getAddress(rc.from) : null;

    if (ev.name === 'Vetoed') {
      const v = { agent, label: policy.labels[agent] ?? null, by: ethers.getAddress(ev.args.by), refundedWei: ev.args.refundedWei, block, hash };
      state.vetoes.push(v);
      agentRec(state, policy, agent).vetoedInScan.push({ block, hash, by: v.by });
      continue;
    }
    if (!sponsored) {
      state.nonSponsoredEvents.push({
        event: ev.name, agent, label: policy.labels[agent] ?? null, block, hash,
        txType: rc?.type ?? null, txFrom: from, status,
        note: 'emitted by a non-0x53 transaction (direct willPay call); not counted as sponsored',
      });
      // A direct willPay call still really installs the mandate (L-04): start a new epoch for it.
      if (ev.name === 'MandateInstalled' && status === 1) {
        const a = agentRec(state, policy, agent);
        a.epoch = { seq: ev.args.seq, digest: ev.args.digest, budgetWei: ev.args.budgetWei, block, hash, direct: true };
        a.calls = [];
      }
      continue;
    }
    const a = agentRec(state, policy, agent);
    if (ev.name === 'MandateInstalled') {
      // A fresh human-signed mandate starts a new epoch; keep only calls of this same tx.
      a.epoch = { seq: ev.args.seq, digest: ev.args.digest, budgetWei: ev.args.budgetWei, block, hash };
      a.calls = a.calls.filter((c) => c.hash === hash);
      continue;
    }
    // Sponsored inside a 0x53 transaction: the vault reserved budget and the tx was mined.
    const gasUsed = BigInt(rc.gasUsed);
    const price = BigInt(rc.effectiveGasPrice ?? 0);
    const call = {
      block, hash, status, nonce: Number(ev.args.nonce), selector: ev.args.selector,
      reservedWei: ev.args.reservedWei, spentWei: gasUsed * price, remainingWei: ev.args.remainingWei,
    };
    if (from !== agent) a.senderMismatch++;
    a.calls.push(call);
    a.history.calls++;
    a.history.reservedWei += call.reservedWei;
    a.history.spentWei += call.spentWei;
    if (status === 0) { a.history.reverts++; a.history.revertTxs.push({ block, hash }); }
  }
}

// ------------------------------------------------------------------ metrics and rules

function metrics(a, rules, toBlock) {
  const calls = a.calls;
  let trailingReverts = 0;
  for (let i = calls.length - 1; i >= 0 && calls[i].status === 0; i--) trailingReverts++;
  let run = 0, maxRun = 0;
  for (const c of calls) { run = c.status === 0 ? run + 1 : 0; maxRun = Math.max(maxRun, run); }

  const win = (end) => {
    const s = { calls: 0, reservedWei: 0n, spentWei: 0n, fromBlock: end - rules.windowBlocks + 1, toBlock: end };
    for (const c of calls) if (c.block >= s.fromBlock && c.block <= end) { s.calls++; s.reservedWei += c.reservedWei; s.spentWei += c.spentWei; }
    return s;
  };
  const peak = { calls: win(-Infinity), reservedWei: win(-Infinity), spentWei: win(-Infinity) };
  for (const c of calls) {
    const w = win(c.block);
    if (w.calls > peak.calls.calls) peak.calls = w;
    if (w.reservedWei > peak.reservedWei.reservedWei) peak.reservedWei = w;
    if (w.spentWei > peak.spentWei.spentWei) peak.spentWei = w;
  }
  return { trailingReverts, maxConsecutiveReverts: maxRun, trailing: win(toBlock), peak };
}

function evaluate(m, rules) {
  const tripped = [];
  if (rules.maxConsecutiveReverts !== null && m.trailingReverts >= rules.maxConsecutiveReverts) {
    tripped.push({ rule: 'maxConsecutiveReverts', value: m.trailingReverts, limit: rules.maxConsecutiveReverts });
  }
  if (rules.maxCallsPerWindow !== null && m.peak.calls.calls >= rules.maxCallsPerWindow) {
    tripped.push({ rule: 'maxCallsPerWindow', value: m.peak.calls.calls, limit: rules.maxCallsPerWindow, window: [m.peak.calls.fromBlock, m.peak.calls.toBlock] });
  }
  if (rules.maxSpendWeiPerWindow !== null && m.peak.spentWei.spentWei >= rules.maxSpendWeiPerWindow) {
    tripped.push({ rule: 'maxSpendWeiPerWindow', value: m.peak.spentWei.spentWei, limit: rules.maxSpendWeiPerWindow, window: [m.peak.spentWei.fromBlock, m.peak.spentWei.toBlock] });
  }
  if (rules.maxReservedWeiPerWindow !== null && m.peak.reservedWei.reservedWei >= rules.maxReservedWeiPerWindow) {
    tripped.push({ rule: 'maxReservedWeiPerWindow', value: m.peak.reservedWei.reservedWei, limit: rules.maxReservedWeiPerWindow, window: [m.peak.reservedWei.fromBlock, m.peak.reservedWei.toBlock] });
  }
  return tripped;
}

async function leashState(p, leash, agent) {
  const ret = await rpc(p, 'eth_call', [{ to: leash, data: leashIface.encodeFunctionData('leashOf', [agent]) }, 'latest']);
  const [s] = leashIface.decodeFunctionResult('leashOf', ret);
  return { active: s.active, seq: s.seq, principal: s.principal, guardian: s.guardian, remainingWei: s.remainingWei };
}

let vetoSigner = null;
async function sendVeto(p, leash, agent) {
  if (!vetoSigner) vetoSigner = wallet(process.env.GUARDIAN_KEY ? 'GUARDIAN_KEY' : 'OPERATOR_KEY', p);
  const c = new ethers.Contract(leash, leashIface, vetoSigner);
  try {
    await c.veto.staticCall(agent);
  } catch (err) {
    return { decision: 'VETO_NOT_AUTHORIZED', signer: vetoSigner.address, error: String(err?.shortMessage || err?.message || err) };
  }
  const tx = await c.veto(agent);
  const rc = await tx.wait(1, 90000).catch(() => null);
  return { decision: rc?.status === 1 ? 'VETO_SENT' : 'VETO_UNCONFIRMED', signer: vetoSigner.address, hash: tx.hash, status: rc?.status ?? null, block: rc?.blockNumber ?? null };
}

async function decide(p, state, policy, leash, toBlock, { onlyAgents = null, vetoed = new Set() } = {}) {
  const out = [];
  for (const a of state.agents.values()) {
    if (onlyAgents && !onlyAgents.has(a.agent)) continue;
    const rules = policy.forAgent(a.agent);
    const m = metrics(a, rules, toBlock);
    const tripped = evaluate(m, rules);
    const st = await leashState(p, leash, a.agent);
    let decision;
    if (!tripped.length) decision = { decision: st.active ? 'OK' : 'INACTIVE' };
    else if (!st.active) decision = { decision: 'TRIPPED_ALREADY_INACTIVE' };
    else if (vetoed.has(a.agent)) decision = { decision: 'VETO_ALREADY_SENT' };
    else if (!BROADCAST) decision = { decision: 'VETO_DRY_RUN', note: 'would call veto(agent); add --broadcast to send' };
    else { decision = await sendVeto(p, leash, a.agent); if (decision.hash) vetoed.add(a.agent); }
    if (tripped.length) console.error(`[watch] ${a.label ?? a.agent}: ${tripped.map((t) => t.rule).join(', ')} -> ${decision.decision}`);
    out.push({
      agent: a.agent, label: a.label,
      onchain: { active: st.active, seq: st.seq, remainingWei: st.remainingWei, principal: st.principal, guardian: st.guardian },
      epoch: a.epoch ? { seq: a.epoch.seq, installedBlock: a.epoch.block, installTx: a.epoch.hash, budgetWei: a.epoch.budgetWei } : 'started before scan range',
      currentEpoch: {
        sponsoredCalls: a.calls.length,
        reverts: a.calls.filter((c) => c.status === 0).length,
        trailingConsecutiveReverts: m.trailingReverts,
        maxConsecutiveReverts: m.maxConsecutiveReverts,
        lastWindow: m.trailing,
        peakWindow: { calls: m.peak.calls.calls, reservedWei: m.peak.reservedWei.reservedWei, spentWei: m.peak.spentWei.spentWei },
      },
      scanTotals: {
        sponsoredCalls: a.history.calls, sponsoredReverts: a.history.reverts,
        reservedWei: a.history.reservedWei, spentWei: a.history.spentWei, revertTxs: a.history.revertTxs,
      },
      vetoedInScan: a.vetoedInScan,
      senderMismatch: a.senderMismatch,
      tripped, ...decision,
    });
  }
  return out;
}

// ------------------------------------------------------------------ main

async function main() {
  loadEnv();
  const d = deployment();
  const p = provider();
  const policyFile = path.resolve(opt('policy', path.join(ROOT, 'js', 'watch-policy.json')));
  const policy = loadPolicy(policyFile);
  const chunk = Number(opt('chunk', policy.chunkBlocks));
  const agentFilter = opt('agent') ? ethers.getAddress(opt('agent')) : null;
  const runId = new Date().toISOString().replace(/[:.]/g, '-');

  const latest = Number(BigInt(await rpc(p, 'eth_blockNumber', [])));
  const toBlock = opt('to') !== null ? Number(opt('to')) : latest;
  const fromBlock = opt('from') !== null ? Number(opt('from')) : Math.max(0, toBlock - policy.defaultLookbackBlocks);
  if (!(fromBlock <= toBlock)) throw new Error(`bad range ${fromBlock}..${toBlock}`);

  const state = newState();
  const vetoed = new Set();
  const report = {
    runId, mode: FOLLOW ? 'follow' : 'once', dryRun: !BROADCAST, leash: d.leash,
    policy: path.relative(ROOT, policyFile).replace(/\\/g, '/'),
  };
  const polls = [];

  const logs = await getLogsChunked(p, d.leash, fromBlock, toBlock, chunk);
  await ingest(p, state, policy, logs, agentFilter);
  state.scanned = { fromBlock, toBlock };
  const agents = await decide(p, state, policy, d.leash, toBlock, { vetoed });
  const summary = {
    ...report, range: { fromBlock, toBlock, latest }, leashLogs: logs.length,
    agents, vetoes: state.vetoes, nonSponsoredEvents: state.nonSponsoredEvents, rpcCalls,
  };
  console.log(json(summary));
  polls.push(summary);

  if (FOLLOW) {
    const interval = Number(opt('interval', policy.followIntervalSeconds)) * 1000;
    let next = toBlock + 1;
    const save = () => SAVE && writeEvidence({ ...report, polls }, runId);
    process.on('SIGINT', () => { save(); process.exit(0); });
    for (;;) {
      await sleep(interval);
      let head;
      try { head = Number(BigInt(await rpc(p, 'eth_blockNumber', []))); } catch (e) { console.error(`[watch] rpc: ${e.message}`); continue; }
      if (head < next) continue;
      const newLogs = await getLogsChunked(p, d.leash, next, head, chunk);
      state.receipts.clear();
      await ingest(p, state, policy, newLogs, agentFilter);
      const touched = new Set(newLogs.map((l) => { try { return ethers.getAddress(leashIface.parseLog(l).args.agent); } catch { return null; } }).filter(Boolean));
      state.scanned.toBlock = head;
      if (touched.size) {
        const res = await decide(p, state, policy, d.leash, head, { onlyAgents: touched, vetoed });
        const poll = { range: { fromBlock: next, toBlock: head }, leashLogs: newLogs.length, agents: res, rpcCalls };
        console.log(json(poll));
        polls.push(poll);
        if (res.some((r) => r.hash)) save();
      }
      next = head + 1;
    }
  }
  if (SAVE) writeEvidence({ ...report, polls }, runId);
}

function writeEvidence(report, runId) {
  const file = opt('out') ? path.resolve(opt('out')) : path.join(ROOT, 'evidence', `watch-${runId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${json(report)}\n`);
  console.error(`[watch] evidence written to ${path.relative(ROOT, file).replace(/\\/g, '/')}`);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
