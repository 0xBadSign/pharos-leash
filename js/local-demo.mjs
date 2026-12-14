#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Prepares a LOCAL anvil chain (chain id 688689) for the judge page, then writes docs/config.local.json.
// Never point this at a public network: it only uses anvil's well-known development accounts.
//
//   anvil --chain-id 688689
//   forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
//     --mnemonics "test test test test test test test test test test test junk" --mnemonic-indexes 0
//   node js/local-demo.mjs            # addresses come from broadcast/ or LEASH_ADDRESS/TREASURY_OPS_ADDRESS
//
// Resulting state:
//   Agent A  active mandate: TreasuryOps.rebalance(amount <= 1000), gasCap 200000, budget 0.01, nonces [0, 1000)
//   Agent B  had the same mandate, then its guardian vetoed it (REVOKED, seq jumped by 2^32)
//   Agent C  no mandate; config.local.json carries a mandate signed for C but not installed (samplePayerData)
// Each mandate is installed by a direct willPay(ctx) transaction from the agent, which persists state just like
// the node's own call during a 0x53 transaction.

import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import { ROOT, leashIface, signMandate, packSelectors, buildCtx, opsIface, REASONS } from './lib.mjs';

const RPC = process.env.LOCAL_RPC_URL || 'http://127.0.0.1:8545';
const PAGE_RPC = process.env.PAGE_RPC_URL || RPC;
// Public anvil/hardhat development mnemonic. Keys derived from it are worthless outside a local chain.
const DEV_MNEMONIC = 'test test test test test test test test test test test junk';

const p = new ethers.JsonRpcProvider(RPC, undefined, { batchMaxCount: 1 });
const chainId = (await p.getNetwork()).chainId;
if (chainId !== 688689n) throw new Error(`expected a local chain with id 688689, got ${chainId}`);
const clientVersion = await p.send('web3_clientVersion', []);
if (!/anvil/i.test(clientVersion)) throw new Error(`refusing to run against a non-anvil node (${clientVersion})`);

const dev = (i) => ethers.HDNodeWallet.fromPhrase(DEV_MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(p);
const operator = dev(0);
const principal = dev(1);
const agents = { A: dev(2), B: dev(3), C: dev(4) };
const guardian = dev(5);

function addresses() {
  if (process.env.LEASH_ADDRESS && process.env.TREASURY_OPS_ADDRESS) {
    return { leash: ethers.getAddress(process.env.LEASH_ADDRESS), ops: ethers.getAddress(process.env.TREASURY_OPS_ADDRESS) };
  }
  const f = path.join(ROOT, 'broadcast', 'Deploy.s.sol', '688689', 'run-latest.json');
  const run = JSON.parse(fs.readFileSync(f, 'utf8'));
  const find = (name) => run.transactions.find((t) => t.transactionType === 'CREATE' && t.contractName === name)?.contractAddress;
  const leash = find('LeashSponsor');
  const ops = find('TreasuryOps');
  if (!leash || !ops) throw new Error(`could not find LeashSponsor/TreasuryOps in ${f}`);
  return { leash: ethers.getAddress(leash), ops: ethers.getAddress(ops) };
}

const { leash, ops } = addresses();
if ((await p.getCode(leash)) === '0x') throw new Error(`no code at ${leash}; deploy first`);
const L = new ethers.Contract(leash, leashIface, operator);

const mandateFor = async (agent) => ({
  agent: agent.address, guardian: guardian.address, target: ops, selectors: packSelectors(['rebalance(uint256)']),
  argIndex: 0, argMax: 1000n, gasCap: 200000n, budgetWei: ethers.parseEther('0.01'), nonceFrom: 0n, nonceUntil: 1000n,
  seq: BigInt((await L.leashOf(agent.address)).seq) + 1n,
});

async function install(agent, payerData) {
  const ctx = buildCtx({
    sender: agent.address, nonce: 0n, gasLimit: 150000n, maxFeePerGas: 10n ** 9n, to: ops,
    data: opsIface.encodeFunctionData('rebalance', [5n]), payerData,
  });
  const [ok, reason] = await L.explain(ctx, agent.address);
  if (!ok) throw new Error(`install preview declined: ${REASONS[Number(reason)]}`);
  const rc = await (await L.connect(agent).willPay(ctx, { gasLimit: 800000n })).wait();
  return rc.hash;
}

await (await L.setPrincipalAllowance(principal.address, ethers.parseEther('1'))).wait();
console.log(`allowance  principal ${principal.address} = 1 PROS`);

for (const label of ['A', 'B']) {
  const a = agents[label];
  const signed = await signMandate(principal, leash, await mandateFor(a));
  console.log(`install    agent ${label} ${a.address} tx ${await install(a, signed.payerData)}`);
}
const vetoTx = await (await L.connect(guardian).veto(agents.B.address)).wait();
console.log(`veto       agent B by guardian ${guardian.address} tx ${vetoTx.hash}`);

const sampleC = await signMandate(principal, leash, await mandateFor(agents.C));
console.log(`signed     mandate for agent C (not installed), digest ${sampleC.digest}`);

const cfg = {
  network: 'Local anvil (chain id 688689)',
  rpc: PAGE_RPC,
  chainId: 688689,
  leash,
  treasuryOps: ops,
  registry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5',
  explorer: '',
  knownAgents: [
    { label: 'A', name: 'active mandate, rebalance only', address: agents.A.address },
    { label: 'B', name: 'vetoed by its guardian', address: agents.B.address },
    { label: 'C', name: 'no mandate installed', address: agents.C.address },
  ],
  samplePayerData: sampleC.payerData,
};
const out = path.join(ROOT, 'docs', 'config.local.json');
fs.writeFileSync(out, `${JSON.stringify(cfg, null, 2)}\n`);
console.log(`wrote      ${path.relative(ROOT, out)}`);
