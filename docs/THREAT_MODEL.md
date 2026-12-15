# Leash threat model

This document lists who can attack Leash, what they can reach, what stops them, and which test proves it.
Line numbers refer to [`src/LeashSponsor.sol`](../src/LeashSponsor.sol) and test names to
[`test/LeashSponsor.t.sol`](../test/LeashSponsor.t.sol). Re-run every cited test with `forge test`.
Protocol facts come from the Pharos sponsored-transaction guide for Atlantic testnet v0.19.0.

See also [KNOWN_LIMITS.md](KNOWN_LIMITS.md) for what Leash does not try to do.

## Scope

In scope: `LeashSponsor.willPay`, `explain`/`preview`, `veto`, the operator functions and the mandate
signature scheme. Out of scope: the Pharos node, the `SponsorRegistry`, the target contract's own logic,
the security of keys held off-chain and the JS tooling (it only builds and signs data the contract re-checks).

## Actors

| Actor | Who | Powers in the contract |
| --- | --- | --- |
| Operator | Deployer of Leash (one address, `operator`, line 125) | Grants principal allowances, pauses, sets global fee and gas caps, funds/locks the vault, exits and sweeps it, can veto any agent, can transfer the operator role (lines 232-270, 219) |
| Principal | A human key that signs mandates off-chain (EIP-712) | Turns part of its allowance into one agent's budget by signing a `Mandate`; can veto its own agents (line 219) |
| Guardian | Address named in the currently installed mandate | Can veto that agent (line 219). Nothing else |
| Agent | An AI process with its own key, normally holding no PROS | Sends `0x53` transactions with Leash as payer; installs a mandate by carrying it in `payerData` |
| Compromised agent | The agent key or process under attacker control | Everything the agent can do, with hostile intent: any calldata, any gas/fee mix, any replay of data it has seen |
| Stranger | Any other address | Can read `explain`, can call `willPay` directly, can copy mempool data |
| Malicious sponsor caller | Anyone calling `willPay` directly as an ordinary transaction instead of the node calling it during `0x53` processing | Same as a stranger, but targets the accounting in `willPay` |
| Other participants | Other agents and principals of the same Leash deployment | Compete for the same vault and, for agents of the same principal, the same allowance |

## Assets

| Asset | Where it lives | Who should be able to move it |
| --- | --- | --- |
| Vault locked balance | `SponsorRegistry.lockedBalanceOf(leash)`; charged by the protocol `gasUsed x effectiveGasPrice` per approved transaction | Spent only for approved calls; exited only by the operator |
| Principal allowance | `principalAllowanceWei[principal]` (line 130). An accounting number, not escrowed PROS | Set by the operator; debited only by an install that principal signed; credited by refunds |
| Agent budget | `_leashes[agent].remainingWei` (line 62). A reservation counter | Decreased only by approved calls of that agent; returned to the principal on veto or reinstall |
| Agent's own PROS | The agent's account balance | Charged by the protocol only when Leash declines (the sender pays for a decline) |

## Protocol facts the design depends on

1. **Declines charge the sender.** A declined `0x53` transaction is still included with `status = 0x0`,
   consumes the sender's nonce and charges the sender for the gas used. An agent with no PROS cannot pay
   for a decline. Leash therefore exposes the same decision read-only through `explain` (lines 199-207) and
   `preview` (lines 190-196) so the agent refuses locally before sending. `explain` and `willPay` share one
   function, `_evaluate` (line 298), so they cannot drift apart.
2. **Approved accounting survives a target revert.** `willPay` commits before the target call. If the target
   reverts, Leash's `remainingWei` debit and `Sponsored` event stay, and the vault pays. Leash meters
   "agreed to pay", not "succeeded" (documented at lines 29-30).
3. **The admission-time `willPay` run is not binding.** The pool runs `willPay` at admission only to infer
   read/write sets and discards its writes. The binding decision happens once, at execution. A transaction
   that looked affordable at admission can be declined at execution, for example when two transactions of the
   same agent land in one block and the first exhausts the budget.
4. **Reservation versus settlement.** Leash reserves `gasLimit x maxFeePerGas` (line 352). The protocol charges
   the vault `gasUsed x effectiveGasPrice`, which is never more. The budget is a conservative upper bound on
   real spend; the difference is not credited back (there is no post-execution hook).
5. **Water level.** The registry admits none of a payer's transactions unless its locked balance is at least
   `max txs per block x max gas per tx x payer maxGasPrice`. Raising the registry gas-price cap
   (`setVaultMaxGasPrice`, line 250) raises the water level. Below it, every agent of the deployment stops
   at admission (`TX_SPONSOR_BELOW_WATER_LEVEL`). A pending vault exit also stops all sponsorship.
6. **Parallelism and write set.** Pharos detects conflicts per storage slot, and every slot `willPay` touches
   joins the transaction's read/write set (declined writes still count). An approved call writes exactly one
   slot, `_leashes[agent].remainingWei` (lines 181-183), so different agents never conflict. An install also
   writes the agent's other `Leash` slots and the principal's allowance slot (lines 386-403), and, when it
   replaces a live mandate, the previous principal's allowance slot (line 388). Installs by agents of the same
   principal therefore serialise with each other (an unlimited allowance is only read at line 390, unless a
   reinstall credits it at line 388); ordinary calls do not.
7. **Determinism.** `willPay` reads no block number, timestamp or hash and makes no external call. Expiry uses
   the agent's own transaction nonce (`ctx.nonce`, line 334), which every node sees identically. Signature
   checking uses the `ecrecover` precompile (line 377). `block.chainid` (line 304) is constant per chain.
8. **Canonical return.** Only ABI `true` counts as approval; Leash returns a Solidity `bool`
   (`test_returnsCanonicalTrue`).

## Threats

Each entry: the attack, what stops it, the test that proves it, and what risk remains.

### T1. Agent calls a function outside its mandate

- **Attack:** a compromised agent asks for sponsored gas for `sweepAll()` or any other selector.
- **Stopped by:** `_selectorAllowed` (lines 419-425) checked at line 338; calldata shorter than 4 bytes and the
  zero selector are rejected (lines 338, 420). Reason `SELECTOR`.
- **Proved by:** `test_declineOutOfMandateSelector`, `testFuzz_outOfMandateSelectorDeclined` (256 random
  selector/tail pairs), `test_multiSelectorAndNoArgBound` (zero selector declined).
- **Residual:** an allowed selector is allowed with any behaviour of the target. Leash bounds which function,
  not what it does.

### T2. Agent calls a different contract

- **Attack:** same selector, different `to`; or a call to Leash itself or to the registry to touch payer state.
- **Stopped by:** `WRONG_TARGET` at line 337; `SELF_TARGET` at line 309; a mandate naming Leash or the registry
  as target is `BAD_MANDATE` (lines 364-368).
- **Proved by:** `test_declineWrongTarget`, `test_badPayerDataAndBadMandate`.
- **Residual:** one target per mandate (see known limits).

### T3. Agent exceeds an argument bound

- **Attack:** `rebalance(1001)` when the mandate allows up to 1000, or calldata truncated so the bounded word is
  missing.
- **Stopped by:** lines 341-347: `ARG_MISSING` if the word is absent, `ARG_BOUND` if above `argMax`.
- **Proved by:** `test_declineArgBound`, `testFuzz_argBound` (approved exactly when `amount <= 1000`).
- **Residual:** only one raw ABI word is bounded, compared as `uint256`. A dynamic argument's word is its
  offset, not its content; negative `int` values compare as huge (declined, which is safe but restrictive).
  Repeated in-bound calls are limited only by the budget and nonce window.

### T4. Agent burns the vault with oversized gas or fees

- **Attack:** set a huge `gasLimit` or `maxFeePerGas` to drain the budget or the vault in a few calls.
- **Stopped by:** global caps `FEE_CAP` (line 310) and `GLOBAL_GAS_CAP` (line 311); per-mandate `GAS_CAP`
  (lines 348-350); the reservation `gasLimit x maxFeePerGas` must fit in `remainingWei` (lines 352-353).
- **Proved by:** `test_declineGasAndFeeCaps`, `test_budgetExhaustion`, `testFuzz_neverExceedsBudget` (random
  gas/fee mixes never reserve more than the budget).
- **Residual:** the vault pays the effective price, at most the reservation, so a mandate costs the vault at
  most its `budgetWei`. A target that reverts still consumes budget (fact 2).

### T5. Agent sends value or batches calls

- **Attack:** attach `value` or several calls to one sponsored transaction to escape per-call checks.
- **Stopped by:** `NOT_SINGLE_CALL` (line 306) and `NONZERO_VALUE` (line 308).
- **Proved by:** `test_declineValueAndMultiCall`.
- **Residual:** none known.

### T6. Spoofed sender

- **Attack:** a caller presents a context whose `sender` is another agent, to spend that agent's budget.
- **Stopped by:** `ctx.sender` must equal `msg.sender` (line 305); state is always keyed by `msg.sender`
  (lines 176, 181).
- **Proved by:** `test_declineSpoofedSender`.
- **Residual:** none known.

### T7. Stolen or front-run mandate

- **Attack:** a stranger copies an install `payerData` from the mempool or from a mined transaction and uses it
  for its own address.
- **Stopped by:** `m.agent` must equal the caller, `WRONG_AGENT` (line 369). The signature covers the agent.
- **Proved by:** `test_declineStolenMandate`; also the JS self-test on anvil (`stolen mandate -> WRONG_AGENT`).
- **Residual:** mandates are public once used; they reveal policy but grant nothing to anyone else.

### T8. Forged or malleable signature

- **Attack:** sign a mandate with a key other than the principal's, or flip a valid signature to its high-s twin.
- **Stopped by:** `ecrecover` must return `m.principal` (lines 377-378); `s` above half the curve order or
  `v` not in {27, 28} after normalisation is `BAD_SIGNATURE` (lines 375-376).
- **Proved by:** `test_declineForgedMandate`, `test_declineHighS`; `test_vZeroOneAccepted` shows `v` in {0, 1}
  is normalised, not rejected.
- **Residual:** principals must be EOAs; contract wallets (ERC-1271) are not supported.

### T9. Replay of an old mandate

- **Attack:** reinstall an earlier, more generous mandate after the principal replaced it.
- **Stopped by:** `m.seq` must be strictly above the stored `seq`, `STALE_SEQ` (line 370).
- **Proved by:** `test_declineReplayedOldMandate`.
- **Residual:** none for older mandates. Unused mandates with a higher `seq` stay valid until a veto (T11).

### T10. Cross-chain or cross-deployment replay

- **Attack:** reuse a mandate signed for another chain or another Leash deployment.
- **Stopped by:** the EIP-712 domain binds `chainId` and `verifyingContract` (line 167); a context for another
  chain, or execution on a chain whose id differs from deployment, is `WRONG_CHAIN` (line 304).
- **Proved by:** `test_declineWrongChain` (context chain id). The domain binding has no dedicated Foundry test;
  the anvil self-test checks that the JS and Solidity digests agree for the deployed address.
- **Residual:** low.

### T11. Compromised agent holds pre-signed renewals and is vetoed

- **Attack:** the principal gave the agent renewal mandates in advance (`seq` 2, 3, ...). After a veto the agent
  installs one to re-arm itself.
- **Stopped by:** `veto` raises the agent's `seq` floor by `VETO_SEQ_JUMP = 2^32` (lines 104, 225), so every
  mandate signed before the veto with `seq` at most `2^32` above the installed one is `STALE_SEQ`. A renewal
  signed with a larger gap survives the veto (L-08). Only a mandate signed after reading the new `seq`, or one
  with such a gap, works.
- **Proved by:** `test_vetoKillsPresignedRenewals`, `test_vetoStopsAgentAndRefunds`.
- **Residual:** renewals with a `seq` gap above `2^32` survive (L-08). The floor saturates at `type(uint64).max` (line 225). A principal who signs a `seq` within
  `2^32` of the maximum makes the agent unrecoverable after a veto; use a new agent key in that case. Repeated
  vetoes only raise the floor (`test_vetoAuthorization`).

### T12. Compromised agent races the guardian's veto

- **Attack:** the agent sees the guardian's `veto` pending and, in the same block, installs a pre-signed renewal
  whose `guardian` is different or zero, so the guardian's veto reverts with `NotAuthorized`.
- **Stopped by:** partly. Only the guardian named in the *currently installed* mandate can veto (line 219), and a
  new mandate replaces the guardian (line 398). The principal and the operator can always veto (line 219), and
  their veto still kills every remaining pre-signed renewal (T11). The renewal still cannot widen the policy
  beyond what the principal signed.
- **Proved by:** `test_vetoAuthorization` (principal and operator can veto; the agent cannot);
  `test_vetoKillsPresignedRenewals` (a renewal with a zero guardian is dead after a veto).
- **Residual:** principals should keep the same guardian in every renewal they pre-sign, or not pre-sign.
  Guardian replacement by a new mandate is by design. Because `willPay` can be called directly with a chosen
  `ctx.nonce`, a pre-signed renewal can be installed at any time, not only once its `nonceFrom` is reached
  (L-04). Guardian pinning is in the [roadmap](ROADMAP.md).

### T13. Agent spends right up to the veto

- **Attack:** the agent sees a veto coming and spends what is left first.
- **Stopped by:** nothing beyond the mandate; it can only make in-mandate calls, each within the caps.
- **Proved by:** `testFuzz_neverExceedsBudget` (spend bounded by the budget).
- **Residual:** up to the remaining budget can be spent on in-mandate calls before the veto lands.

### T14. Agent outlives its intended lifetime

- **Attack:** an idle or forgotten mandate is used much later.
- **Stopped by:** the agent-nonce window (lines 334-336); every transaction the agent sends, sponsored or not,
  advances its nonce.
- **Proved by:** `test_nonceWindowExpiry`.
- **Residual:** there is no wall-clock expiry by design (determinism, fact 7). An agent that sends nothing keeps
  its mandate until a veto.

### T15. Unauthorised veto or operator action

- **Attack:** the agent vetoes itself to move budget, or a stranger calls operator functions.
- **Stopped by:** `veto` requires guardian, principal or operator (lines 219-221) and an existing leash
  (line 218); `onlyOperator` (lines 156-159) guards allowance, config, vault and sweep functions.
- **Proved by:** `test_vetoAuthorization`, `test_operatorOnly`.
- **Residual:** a veto refund always goes to the principal's allowance (line 226), never to the caller, so even
  an authorised veto moves nothing to the vetoer. `transferOperator`, `fundAndLock`, `setVaultMaxGasPrice`,
  `requestVaultExit` and `claimVaultExit` use the same modifier but are not individually tested for rejection.

### T16. Principal overspends its allowance

- **Attack:** a principal signs mandates whose budgets exceed what the operator granted.
- **Stopped by:** `NO_ALLOWANCE` (lines 380-382); the install debits the allowance (line 390) in the same frame.
  When the agent already holds a live mandate from the same principal, its unspent budget counts toward the new
  one (line 381) and is credited back before the debit (line 388).
- **Proved by:** `test_noAllowance`, `test_installThenSponsor`, `test_reinstallRefundsUnspentToSamePrincipal`.
- **Residual:** allowances are accounting, not escrow. The sum of all allowances may exceed the vault (see
  known limits).

### T17. Reinstall under a different principal

- **Attack:** an agent with a live mandate from principal P1 installs a mandate from P2, hoping P1's unspent
  budget is lost or moves to P2.
- **Stopped by:** P1's unspent budget is credited back to P1 (line 388); P2 is debited the full new budget
  (line 390); P1's remainder does not count toward P2's allowance check (line 381).
- **Proved by:** `test_reinstallAcrossPrincipalsRefundsOldPrincipal`.
- **Residual:** P1's guardian loses control of the agent once P2's mandate is installed. This requires P2 to sign
  for that agent and the operator to have granted P2 an allowance.

### T18. Unlimited allowance breaks accounting

- **Attack:** with `principalAllowanceWei = type(uint256).max`, a refund overflows and makes `veto` revert, so
  an agent cannot be stopped.
- **Stopped by:** `type(uint256).max` means unlimited and is never debited (line 390); every credit saturates
  (`_satAdd`, lines 408-417).
- **Proved by:** `test_vetoWorksWithMaxAllowance`.
- **Residual:** saturation means a finite allowance that is credited past the maximum becomes unlimited. Only
  an operator setting values near `2^256` can reach this.

### T19. Malicious sponsor caller (direct `willPay` call)

- **Attack:** anyone calls `willPay` as an ordinary transaction to change Leash state without a sponsored
  transaction.
- **Stopped by:** all state is keyed by `msg.sender` and `ctx.sender` must equal it (lines 176, 305). A stranger
  reaches only its own empty leash (`NO_MANDATE`, line 322) or must hold a mandate signed for itself.
- **Proved by:** `test_declineSpoofedSender`, `test_declineNoMandate`, `test_agentsAreIsolated`.
- **Residual:** an agent can call `willPay` directly with its own valid context and reduce its own
  `remainingWei` without the vault paying anything. This only wastes that agent's reservation (the principal
  gets back less on veto); it moves no PROS and costs the caller its own gas. The same direct call can carry
  an install with a fabricated `ctx.nonce`, and it emits `Sponsored`/`MandateInstalled` events with no
  sponsored transaction behind them (L-04).

### T20. Draining by declined transactions

- **Attack:** a compromised agent sends many out-of-mandate transactions hoping the vault pays for them.
- **Stopped by:** declines are paid by the sender (fact 1), and a decline writes nothing in Leash.
- **Proved by:** `test_declineWritesNothing`.
- **Residual:** an agent with PROS burns its own PROS; an agent with none cannot get declined transactions paid.
  Honest agents avoid declines by calling `explain` first.

### T21. One agent starves or slows another

- **Attack:** a busy agent spends shared budget or forces other agents' transactions to run serially.
- **Stopped by:** per-agent budget slot (line 62) and the single write on an approved call (lines 181-183).
- **Proved by:** `test_agentsAreIsolated`, `test_approvedCallWritesOnlyAgentSlot` (exactly one storage write,
  in the caller's `remainingWei` slot).
- **Residual:** installs of agents with the same principal share the allowance slot (fact 6). All agents share
  the vault and the water level (fact 5); oversubscribed allowances let busy agents drain the vault for others.

### T22. Malformed `payerData` crashes or confuses the sponsor

- **Attack:** wrong-length data, an invalid mandate (empty window, zero budget, zero selectors), or bytes that
  do not decode.
- **Stopped by:** exact length check `BAD_PAYER_DATA` (line 362); sanity checks `BAD_MANDATE` (lines 364-368);
  a decode revert is a decline under the protocol (comment at line 23).
- **Proved by:** `test_badPayerDataAndBadMandate`.
- **Residual:** a decode revert gives `explain` callers a revert rather than a reason code.

### T23. Install transaction runs out of gas

- **Attack/failure:** the first transaction carries decoding, `ecrecover` and cold storage writes and runs out
  of gas, which looks like a decline the agent pays for.
- **Stopped by:** the install may use `gasCap + INSTALL_GAS_ALLOWANCE` (300,000) (lines 102, 348); later calls
  are held to `gasCap`.
- **Proved by:** `test_installGasAllowance`, `test_installFitsInAllowedGas`.
- **Residual:** `willPay` alone uses 213,039 gas on the Foundry EVM. On Atlantic, the two live install
  transactions (`CTRL_B_INSTALL`, `A_INSTALL` in `evidence/boundaries.json`) used 250,531 and 250,523 gas for
  the whole transaction under a 450,000 limit (`gasCap` 150,000 + 300,000), so the allowance held on Atlantic
  with margin. A different target or a later network version can change this.

### T24. Operator misbehaves or loses its key

- **Attack:** the operator pauses, sets allowances to zero or unlimited, vetoes agents, exits and sweeps the
  vault, transfers the role to a wrong address.
- **Stopped by:** nothing in the contract. The operator is trusted.
- **Proved by:** `test_pause`, `test_vaultLifecycle` (the operator can exit and sweep), `test_operatorOnly`.
- **Residual:** full trust in one key. Use a multisig or a key held offline for the operator role.

### T25. Compromised principal key

- **Attack:** the attacker signs mandates for agents it controls.
- **Stopped by:** spend is bounded by that principal's allowance (T16), which the operator can set to zero.
  Agents already installed keep their budget until vetoed by the guardian, principal or operator.
- **Proved by:** `test_noAllowance`, `test_vetoAuthorization`.
- **Residual:** up to the principal's allowance plus its agents' remaining budgets. Setting the allowance to
  zero is not enough on its own: the attacker can veto its own agents, which credits their budgets back to the
  zeroed allowance, and then sign new mandates (L-03). Use the runbook in L-03.

### T26. Admission/execution mismatch

- **Attack/failure:** two transactions of the same agent land in one block; both fit at admission, the second is
  declined at execution and the agent pays the decline.
- **Stopped by:** cannot be stopped inside `willPay` (fact 3). Agents can keep one transaction in flight and
  re-check `explain` after each receipt.
- **Proved by:** not provable in Foundry; it is a protocol property.
- **Residual:** an occasional decline paid by the agent when it pipelines transactions near the end of its budget.

## Review findings (L-01 to L-08)

A later adversarial AI review of the deployed contract found the issues below. None lets an agent get calls
paid outside what a principal signed, or lets anyone move PROS out of the vault. The deployed contract is not
redeployed during the challenge, so each has an off-chain mitigation now and a contract fix in the
[roadmap](ROADMAP.md). The same list, phrased as limits, is in [KNOWN_LIMITS.md](KNOWN_LIMITS.md#review-findings).

| ID | Severity | Finding | Mitigation now | Contract fix (roadmap) |
| --- | --- | --- | --- | --- |
| L-01 | Low | A signed mandate for an agent that never installed one cannot be revoked: `veto` reverts `NotActive` while `seq == 0` (line 218) | Do not hand out mandates before they are needed; use short nonce windows; the operator can pause, or set the principal's allowance to 0 so the install fails with `NO_ALLOWANCE` | Veto at `seq == 0`, or a principal revoke registry checked at install |
| L-02 | Low | One `argIndex`/`argMax` bound is shared by all selectors (lines 341-347). On a selector with fewer arguments, the agent can pad calldata with an in-bound word and the bound means nothing for that selector | The CLI refuses to sign a multi-selector mandate with an argument bound unless forced; principals should bound only single-selector mandates | Per-selector bounds and an exact calldata length check |
| L-03 | Low | The operator cannot cut off a compromised principal in one step: veto refunds credit the principal's allowance even after it was set to 0 (line 226), so an attacker holding the principal key can veto its own agents and sign new mandates with the refund | Runbook: `setConfig(paused = true)`; veto every agent of the principal (from `MandateInstalled` events); `setPrincipalAllowance(P, 0)`; unpause | A frozen-principal flag that blocks installs and redirects refunds |
| L-04 | Low | `willPay` can be called directly as a normal transaction with a fabricated context (only `ctx.sender` is checked). So `nonceFrom` is not a not-before guard for installs: a pre-signed future renewal can be installed at once. Such calls also emit `Sponsored` and `MandateInstalled` with no sponsored transaction behind them | Treat every pre-signed renewal as live from the moment it is signed. Tooling counts sponsorship only from events in type-`0x53` transactions whose payer is Leash | Guardian pinning on renewals; see the roadmap for why a not-before guard needs care |
| L-05 | Info | The priority fee is not capped. If the registry cap is above the base fee, an agent can set a tip that the vault pays to the block producer, inside its budget | Today the registry cap (1 gwei) equals the base fee, so the tip is forced to 0 | `maxPriorityFeePerGasCap` checked against `ctx.effectivePriorityFeePerGas` |
| L-06 | Low | Liveness cliff: the registry cap equals the base fee (1 gwei), so any base-fee rise stops admission for every agent until the operator raises the cap | Raise the cap with `setVaultMaxGasPrice` and Leash's `maxFeePerGasCap` together. The water level is about 20 PROS per gwei of cap, so the 45 PROS vault covers a cap up to about 2.2 gwei | Operational; no contract change planned |
| L-07 | Info | The judge page accepts `?rpc=`, `?leash=` and `?ops=` overrides, so a crafted link can show attacker-chosen data on the project's Pages origin, with only a small "connection overrides" notice | Open the page without query parameters, or use the reset button; a clearer banner is planned | Not a contract issue |
| L-08 | Info | `veto` invalidates only mandates with `seq` at most `2^32` above the installed one (line 225). A renewal signed with a larger gap survives a veto | The CLI refuses to sign with a large `seq` gap | Covered by the principal revoke registry (L-01 fix) |

Notes:

- L-01 and L-08 only matter if a principal signs mandates in advance or with unusual `seq` values. The CLI signs
  `seq = installed + 1` by default.
- L-04 does not let anyone spend another agent's budget (T6, T19 still hold). It weakens assumptions about
  *when* a signed renewal becomes usable and about what an event proves.
