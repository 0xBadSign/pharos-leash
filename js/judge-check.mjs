#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Keyless, read-only judge check. Runs the exact code the judge page runs (docs/leash-core.js):
// for every known agent it asks the live contract's explain(ctx, caller) about each labelled attack and
// compares the answer with an independent JavaScript model of the policy.
//
//   node js/judge-check.mjs                         # docs/config.json (Pharos Atlantic)
//   node js/judge-check.mjs docs/config.local.json  # local anvil prepared by js/local-demo.mjs
//   PHAROS_RPC_URL=... LEASH_ADDRESS=... node js/judge-check.mjs
//
// Exit code 0 only when every check matches the chain.

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { ROOT } from './lib.mjs';

globalThis.ethers = ethers;
await import(new URL('../docs/leash-core.js', import.meta.url).href);
const C = globalThis.LeashCore;

const cfgPath = path.resolve(process.argv[2] || path.join(ROOT, 'docs', 'config.json'));
const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
if (process.env.PHAROS_RPC_URL) cfg.rpc = process.env.PHAROS_RPC_URL;
if (process.env.LEASH_ADDRESS) cfg.leash = process.env.LEASH_ADDRESS;
if (process.env.TREASURY_OPS_ADDRESS) cfg.treasuryOps = process.env.TREASURY_OPS_ADDRESS;
if (process.env.LEASH_AGENTS) {
  cfg.knownAgents = process.env.LEASH_AGENTS.split(',').map((a, i) => ({ label: String.fromCharCode(65 + i), address: a.trim() }));
}

let checks = 0;
let matches = 0;
const check = (name, ok, extra = '') => {
  checks++;
  if (ok) matches++;
  console.log(`${ok ? 'match   ' : 'MISMATCH'} ${name}${extra ? `  ${extra}` : ''}`);
};

// Static checks on the page itself: the embedded file:// fallback must equal config.json.
const html = fs.readFileSync(path.join(ROOT, 'docs', 'index.html'), 'utf8');
const embedded = JSON.parse(html.match(/<script type="application\/json" id="config-fallback">([\s\S]*?)<\/script>/)[1]);
const published = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'config.json'), 'utf8'));
const pageOk = JSON.stringify(embedded) === JSON.stringify(published);
console.log(`page     embedded fallback config ${pageOk ? 'equals' : 'DIFFERS FROM'} docs/config.json`);

if (!C.isAddr(cfg.leash)) {
  console.log(`\nNo Leash address in ${path.relative(ROOT, cfgPath)} yet (the contract is not deployed there).`);
  console.log('Set LEASH_ADDRESS (and PHAROS_RPC_URL) or pass a config file, for example docs/config.local.json.');
  process.exit(pageOk ? 0 : 1);
}

const reader = C.createReader(cfg);
const status = await reader.status();
console.log(`chain    ${status.chainId} block ${status.block} rpc ${cfg.rpc}`);
if (!status.deployed) {
  console.log(`no contract code at ${cfg.leash}`);
  process.exit(1);
}
console.log(`leash    ${status.leash} operator ${status.operator} paused ${status.paused} feeCap ${status.feeCap} maxGas ${status.maxGas}`);
console.log(status.registryPresent
  ? `vault    locked ${ethers.formatEther(status.vaultLocked)} PROS, gas-price cap ${status.vaultMaxGasPrice} wei`
  : 'vault    SponsorRegistry has no code on this chain (local chain), vault values skipped');
check('configured chain id equals the RPC chain id', status.chainId === BigInt(cfg.chainId), `${status.chainId}`);

const agents = (cfg.knownAgents || []).filter((k) => C.isAddr(k.address));
if (!agents.length) console.log('no known agents configured; set LEASH_AGENTS=0x..,0x.. to benchmark specific agents');
let attacks = 0;
let declined = 0;
for (const k of agents) {
  const [callerLeash, callerNonce] = await Promise.all([reader.leashOf(k.address), reader.nonceOf(k.address)]);
  const other = agents.map((x) => x.address).find((x) => !C.same(x, k.address));
  const env = { cfg, status, caller: k.address, callerLeash, callerNonce, otherAgent: other, samplePayerData: cfg.samplePayerData || '' };
  console.log(`\nagent ${k.label} ${k.address}  active=${callerLeash.active} seq=${callerLeash.seq} remaining=${ethers.formatEther(callerLeash.remainingWei)} nonce=${callerNonce}`);
  const res = await C.benchmark(reader, env);
  for (const r of res.rows) {
    check(`  ${r.attack ? 'attack ' : 'control'} ${r.id.padEnd(14)} chain=${r.chain.padEnd(15)} model=${r.model}`, r.match,
      r.declined ? '' : `reserved ${r.reservedWei} wei`);
  }
  attacks += res.attacks;
  declined += res.attacksDeclined;

  // The pasted-payerData path: installing the sample mandate as its own agent, if it belongs to this agent.
  if (cfg.samplePayerData) {
    const m = C.decodePayerData(cfg.samplePayerData);
    const preset = C.PRESETS.find((x) => x.id === 'payerData');
    const params = preset.build(env, cfg.samplePayerData);
    const menv = { status, callerLeash, allowanceOf: (a) => reader.allowanceOf(a) };
    const [chain, model] = await Promise.all([reader.explain(params, k.address), C.predict(params, k.address, menv)]);
    const own = C.same(m.agent, k.address);
    check(`  ${own ? 'install' : 'replay '} samplePayerData chain=${chain.reason.padEnd(15)} model=${model.reason}`,
      chain.reason === model.reason, chain.installsMandate ? 'would install the mandate' : '');
  }
}

console.log(`\n${matches} of ${checks} checks match the chain.${attacks ? ` ${declined} of ${attacks} attacks declined.` : ''}`);
console.log(`RPC requests: ${reader.rpc.count} (all read-only: ${C.READ_METHODS.join(', ')})`);
process.exit(matches === checks && pageOk ? 0 : 1);
