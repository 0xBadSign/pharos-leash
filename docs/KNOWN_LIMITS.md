# Leash known limits

An honest list of what Leash does not do, or does only partly. Threats and their tests are in
[THREAT_MODEL.md](THREAT_MODEL.md). Line numbers refer to [`src/LeashSponsor.sol`](../src/LeashSponsor.sol).

## Status

- **No audit.** No human security audit has been done. One independent AI review pass found three issues, each
  fixed with a regression test (`test_vetoKillsPresignedRenewals`, `test_installGasAllowance` /
  `test_installFitsInAllowedGas`, `test_vetoWorksWithMaxAllowance`).
- **AI-assisted code.** The contract, tests, tooling and documents were written with an AI coding assistant.
- **Testnet only.** Built for Pharos Atlantic testnet v0.19.0 (chain 688689). Not intended for value on any
  mainnet. Protocol behaviour it relies on (decline charging, water level, admission rules) may change between
  network versions.
- **Local testing first.** Foundry tests use a mock registry, and the local anvil run cannot execute `0x53`
  transactions. The contract logic is checked locally; the end-to-end sponsored path can only be checked on
  Atlantic.

## Policy expressiveness

- **One target per mandate** (line 40). An agent that needs two contracts needs two agent keys.
- **Up to four selectors** (line 41, `bytes16`), and the zero selector is never allowed (line 420). Calls with
  less than four bytes of calldata (plain transfers, fallback) are never sponsored.
- **One bounded argument word** (lines 42-43, 341-347). It is a raw 32-byte ABI word compared as `uint256`
  with an inclusive maximum: no lower bound, no allowlist of addresses, no bound on dynamic data (the word of a
  `bytes` or array argument is its offset), and signed negative values compare as very large.
- **No rate limit in time.** Throughput is limited only by the budget, the per-call gas cap and the nonce window.
- **No value transfers and no batches.** `value` must be zero and there must be exactly one call (lines 306-308).
- **No control over what the target does.** An allowed selector is allowed with all of the target's behaviour.

## Accounting

- **The budget is a reservation, not actual spend.** Each approved call debits `gasLimit x maxFeePerGas`
  (line 352). The vault is charged `gasUsed x effectiveGasPrice`, which is never more, and the difference is not
  credited back. Agents should size `gasLimit` from an estimate.
- **Failed calls still cost budget.** If the target reverts after approval, the debit stays and the vault pays
  (protocol rule).
- **Refunds go to the principal's allowance, not to anyone's PROS** (lines 226, 388). Apart from the gas the
  protocol charges for approved calls, PROS leaves the vault only through the operator's exit and sweep.
- **Allowances are not escrow.** `principalAllowanceWei` is a number the operator sets (line 232). The sum of all
  allowances and budgets can exceed the vault's locked balance; nothing enforces coverage.
- **Unlimited allowance is a sentinel.** `type(uint256).max` is never debited (line 390), and credits saturate
  (lines 412-417), so a finite allowance credited past the maximum also becomes unlimited.
- **Direct `willPay` calls reduce the caller's own budget.** An agent (or anyone with a mandate) can call
  `willPay` as an ordinary transaction and consume its own reservation without the vault paying. Nothing is
  stolen, but the wasted part is not returned on veto.
- **Global quantities are off-chain.** Leash keeps no total-sponsored counter, on purpose (parallelism).
  Aggregate spend comes from `Sponsored` events and receipts.

## Lifetime and revocation

- **No time-based expiry, by design.** `willPay` must be deterministic, so it does not read timestamps or block
  numbers. Expiry is an agent-nonce window (line 334). Every transaction the agent sends advances the nonce, but
  an agent that sends nothing keeps its mandate indefinitely.
- **The guardian must watch.** Nothing vetoes automatically. Someone has to monitor `Sponsored` events and call
  `veto`. Before the veto lands, the agent can spend its remaining budget on in-mandate calls.
- **The guardian can be replaced by a new mandate** (line 398). A pre-signed renewal naming another guardian,
  if installed first, removes the old guardian's veto right. The principal and the operator can always veto.
- **The `seq` floor can saturate.** Each veto adds `2^32` up to `type(uint64).max` (line 225). A principal that
  signs `seq` values close to the maximum can leave an agent permanently unusable after a veto.
- **Re-enabling after a veto needs a fresh signature** that reads the new `seq`. Pre-signed renewals are dead.

## Trust and operations

- **The operator is fully trusted.** It can pause, set any allowance, veto any agent, change the fee and gas
  caps, exit and sweep the vault, and transfer the role (lines 216-270). There is no timelock or multisig in the
  contract.
- **The vault is shared.** All agents depend on one locked balance and one water level. Raising the registry
  gas-price cap raises the water level; a pending vault exit stops sponsorship for everyone.
- **`maxFeePerGasCap` is not tied to the registry cap.** The operator must keep the Leash fee cap (line 127) at or
  below the registry's `maxGasPrice`; a mismatch makes transactions fail at admission instead of returning a
  Leash reason.
- **Declines cost the agent.** A declined `0x53` transaction charges the sender. An agent with no PROS cannot pay
  for one, and pipelined transactions can be declined at execution even if they passed admission. Agents should
  call `explain` before every send and keep one transaction in flight near the end of a budget.
- **Principals must be EOAs.** Signatures are checked with `ecrecover` only (line 377); ERC-1271 contract
  wallets are not supported.
- **Installs serialise per principal.** An install writes the principal's allowance slot, so installs of
  several agents of the same principal conflict (an unlimited allowance is only read, unless a reinstall
  credits it back). Ordinary calls write only the agent's own slot.
- **The install gas allowance is fixed** at 300,000 (line 102), measured on the Foundry EVM rather than on
  Atlantic.
- **Malformed `payerData` reverts in `explain`.** It is still a decline for `willPay`, but read-only callers see
  a revert instead of a reason code when the bytes do not ABI-decode.
