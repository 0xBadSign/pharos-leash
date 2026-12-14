// SPDX-License-Identifier: Apache-2.0
// Cross-checks the JS mandate signer against the deployed Solidity verifier on a local anvil fork-free chain:
//   anvil --chain-id 688689 & forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast ...
//   LEASH_ADDRESS=.. TREASURY_OPS_ADDRESS=.. PHAROS_RPC_URL=http://127.0.0.1:8545 node js/selftest.mjs
import { ethers } from 'ethers';
import { leashIface, signMandate, packSelectors, buildCtx, REASONS, opsIface } from './lib.mjs';

const rpc = new ethers.JsonRpcProvider(process.env.PHAROS_RPC_URL || 'http://127.0.0.1:8545');
const leash = ethers.getAddress(process.env.LEASH_ADDRESS);
const ops = ethers.getAddress(process.env.TREASURY_OPS_ADDRESS);
// anvil default account 0 is the deployer/operator.
const operator = ethers.HDNodeWallet.fromPhrase('test test test test test test test test test test test junk').connect(rpc);
const principal = ethers.Wallet.createRandom().connect(rpc);
const agent = ethers.Wallet.createRandom();
const stranger = ethers.Wallet.createRandom().connect(rpc);

let failures = 0;
const check = (name, cond, extra = '') => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name} ${extra}`);
  if (!cond) failures++;
};

const L = new ethers.Contract(leash, leashIface, operator);
await (await L.setPrincipalAllowance(principal.address, ethers.parseEther('1'))).wait();

const mandate = {
  agent: agent.address, guardian: operator.address, target: ops, selectors: packSelectors(['rebalance(uint256)']),
  argIndex: 0, argMax: 1000n, gasCap: 200000n, budgetWei: ethers.parseEther('0.01'), nonceFrom: 0n, nonceUntil: 10n, seq: 1n,
};
const good = await signMandate(principal, leash, mandate);
const onchainDigest = await L.mandateDigest(Object.values(good.mandate).length ? [
  good.mandate.principal, good.mandate.agent, good.mandate.guardian, good.mandate.target, good.mandate.selectors,
  good.mandate.argIndex, good.mandate.argMax, good.mandate.gasCap, good.mandate.budgetWei, good.mandate.nonceFrom,
  good.mandate.nonceUntil, good.mandate.seq,
] : []);
check('EIP-712 digest JS == Solidity', onchainDigest === good.digest, good.digest);
check('payerData length 449', ethers.getBytes(good.payerData).length === 449);

const explain = async (caller, data, payerData) => {
  const ctx = buildCtx({ sender: caller, nonce: 0n, gasLimit: 150000n, maxFeePerGas: 10n ** 9n, to: ops, data, payerData });
  const r = await L.explain(ctx, caller);
  return REASONS[Number(r.reason)];
};
const rebalance5 = opsIface.encodeFunctionData('rebalance', [5]);
check('install + call approved', (await explain(agent.address, rebalance5, good.payerData)) === 'OK');
check('stolen mandate -> WRONG_AGENT', (await explain(stranger.address, rebalance5, good.payerData)) === 'WRONG_AGENT');
const fsig = ethers.Signature.from(stranger.signingKey.sign(good.digest));
const forgedPd = ethers.concat([ethers.dataSlice(good.payerData, 0, 384), fsig.r, fsig.s, new Uint8Array([fsig.v])]);
check('signature by non-principal -> BAD_SIGNATURE', (await explain(agent.address, rebalance5, forgedPd)) === 'BAD_SIGNATURE');
check('no mandate -> NO_MANDATE', (await explain(agent.address, rebalance5, '0x')) === 'NO_MANDATE');
check('out-of-mandate selector', (await explain(agent.address, opsIface.encodeFunctionData('sweepAll'), good.payerData)) === 'SELECTOR');

// willPay through eth_call as the agent must return canonical true.
const ctx = buildCtx({ sender: agent.address, nonce: 0n, gasLimit: 150000n, maxFeePerGas: 10n ** 9n, to: ops, data: rebalance5, payerData: good.payerData });
const ret = await rpc.call({ from: agent.address, to: leash, data: leashIface.encodeFunctionData('willPay', [ctx]) });
check('willPay eth_call returns canonical true', ret === ethers.zeroPadValue('0x01', 32), ret);

console.log(failures ? `\n${failures} failure(s)` : '\nall JS<->Solidity checks passed');
process.exit(failures ? 1 : 0);
