// SPDX-License-Identifier: Apache-2.0
// Local-only setup for the attack benchmark on an anvil chain started with --chain-id 688689.
// Keys come from the public anvil test mnemonic at runtime (index 0 operator, 1 principal, 2 agent).
//   1. operator grants the principal an allowance; the agent sends one plain tx (window opens at nonce 1);
//   2. principal signs a mandate for the agent (EIP-712, off-chain);
//   3. the agent installs it with a real willPay transaction (anvil has no 0x53 type, so the agent calls
//      willPay directly; msg.sender is the agent exactly as in sponsored execution).
// Prints the agent address for `node js/bench.mjs --agent <address>`.
//
//   LEASH_ADDRESS=.. TREASURY_OPS_ADDRESS=.. PHAROS_RPC_URL=http://127.0.0.1:8545 node js/bench/anvil-setup.mjs

import { ethers } from 'ethers';
import { leashIface, opsIface, signMandate, packSelectors, buildCtx, REASONS } from '../lib.mjs';

const MNEMONIC = 'test test test test test test test test test test test junk';
const rpcUrl = process.env.PHAROS_RPC_URL || 'http://127.0.0.1:8545';
if (!/127\.0\.0\.1|localhost/.test(rpcUrl)) throw new Error('anvil-setup is local-only');
const rpc = new ethers.JsonRpcProvider(rpcUrl);
const key = (i) => ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${i}`).connect(rpc);
const [operator, principal, agent] = [key(0), key(1), key(2)];
const leash = ethers.getAddress(process.env.LEASH_ADDRESS);
const ops = ethers.getAddress(process.env.TREASURY_OPS_ADDRESS);
const L = new ethers.Contract(leash, leashIface, operator);

await (await L.setPrincipalAllowance(principal.address, ethers.parseEther('0.01'))).wait();
// One plain agent transaction first, so the mandate window can open at nonce 1 and the
// "nonce before the window" attack (nonceFrom - 1) is expressible.
await (await agent.sendTransaction({ to: agent.address, value: 0n })).wait();

const signed = await signMandate(principal, leash, {
  agent: agent.address, guardian: operator.address, target: ops, selectors: packSelectors(['rebalance(uint256)']),
  argIndex: 0, argMax: 1000n, gasCap: 200000n, budgetWei: 400_000_000_000_000n, nonceFrom: 1n, nonceUntil: 50n, seq: 1n,
});

const nonce = BigInt(await rpc.getTransactionCount(agent.address));
const ctx = buildCtx({
  sender: agent.address, nonce, gasLimit: 100000n, maxFeePerGas: 10n ** 9n, to: ops,
  data: opsIface.encodeFunctionData('rebalance', [5]), payerData: signed.payerData,
});
const pre = await new ethers.Contract(leash, leashIface, rpc).explain(ctx, agent.address);
if (!pre.ok) throw new Error(`install would be declined: ${REASONS[Number(pre.reason)]}`);

const tx = await agent.sendTransaction({ to: leash, nonce: Number(nonce), data: leashIface.encodeFunctionData('willPay', [ctx]) });
const rc = await tx.wait();
const installed = rc.logs.map((l) => { try { return leashIface.parseLog(l); } catch { return null; } }).filter(Boolean).map((e) => e.name);
const st = await L.leashOf(agent.address);
console.log(`install tx ${tx.hash} status ${rc.status} events ${installed.join(',')}`);
console.log(`agent seq ${st.seq} active ${st.active} remainingWei ${st.remainingWei}`);
console.log(`BENCH_AGENT=${agent.address}`);
