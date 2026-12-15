// Deploys TreasuryOps and LeashSponsor to Pharos Atlantic from the compiled Foundry artifacts
// (run `forge build` first) and writes deployments/leash-688689.json.
// Usage: node js/deploy.mjs [--broadcast]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import { loadEnv, provider } from './lib.mjs';

loadEnv();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = '0x6971878D08a820dCd2ac83a879752788aDE4F6C5';
const FEE_CAP = BigInt(process.env.LEASH_FEE_CAP_WEI || 2_000_000_000n);
const GAS_PER_TX = BigInt(process.env.LEASH_MAX_GAS_PER_TX || 600_000n);
const broadcast = process.argv.includes('--broadcast');

const art = (f, n) => JSON.parse(fs.readFileSync(path.join(ROOT, 'out', f, `${n}.json`), 'utf8'));
const p = provider();
const op = new ethers.Wallet(process.env.OPERATOR_KEY, p);

const block = await p.getBlock('latest');
const gasPrice = (block.baseFeePerGas * 3n) / 2n; // 1.5x base fee, legacy tx
const bal = await p.getBalance(op.address);
console.log(`operator ${op.address} balance ${ethers.formatEther(bal)} PROS, gasPrice ${gasPrice}`);

async function deploy(name, file, args) {
  const a = art(file, name);
  const f = new ethers.ContractFactory(a.abi, a.bytecode.object, op);
  const txReq = await f.getDeployTransaction(...args);
  const gas = (await p.estimateGas({ ...txReq, from: op.address }) * 12n) / 10n;
  console.log(`${name}: gas ${gas}, max cost ${ethers.formatEther(gas * gasPrice)} PROS`);
  if (!broadcast) return null;
  const tx = await op.sendTransaction({ ...txReq, type: 0, gasPrice, gasLimit: gas });
  const r = await tx.wait();
  if (r.status !== 1) throw new Error(`${name} deploy failed: ${tx.hash}`);
  console.log(`${name} at ${r.contractAddress} (tx ${tx.hash}, block ${r.blockNumber}, gasUsed ${r.gasUsed})`);
  return { address: r.contractAddress, tx: tx.hash, block: r.blockNumber };
}

const ops = await deploy('TreasuryOps', 'TreasuryOps.sol', []);
const leash = await deploy('LeashSponsor', 'LeashSponsor.sol', [REGISTRY, FEE_CAP, GAS_PER_TX]);
if (!broadcast) { console.log('dry run; pass --broadcast'); process.exit(0); }

const out = {
  chainId: 688689,
  registry: REGISTRY,
  operator: op.address,
  leash: leash.address,
  treasuryOps: ops.address,
  leashDeployTx: leash.tx,
  leashDeployBlock: leash.block,
  treasuryOpsDeployTx: ops.tx,
  treasuryOpsDeployBlock: ops.block,
  maxFeePerGasCap: FEE_CAP.toString(),
  maxGasPerTx: GAS_PER_TX.toString(),
};
fs.mkdirSync(path.join(ROOT, 'deployments'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'deployments', 'leash-688689.json'), JSON.stringify(out, null, 2) + '\n');
console.log('wrote deployments/leash-688689.json');
