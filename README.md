# Leash: mandate-bound gas for AI agents on Pharos

**Give an AI agent sponsored gas without giving it a blank cheque.** Leash is a Pharos `0x53` gas payer (`willPay`, selector `0x1e0cf379`). It pays only for calls inside a mandate a human signed. A guardian can stop the agent within one block.

- **The agent key holds 0 PROS.** It can only spend sponsored gas inside an EIP-712 **mandate** its human principal signed off-chain. The mandate sets:
  - one target contract and up to four function selectors;
  - an upper bound on one argument;
  - a per-call gas cap;
  - a wei budget;
  - an expiry measured in the agent's own nonces.
- **The rules live in the payer, not in the agent.** A prompt-injected or compromised agent process can sign whatever it likes. `willPay` declines anything outside the mandate, and the agent pays its own gas for the attempt.
- **One-transaction onboarding.** The agent's first `0x53` carries the signed mandate in `payerData`. `willPay` verifies it, moves budget from the principal's allowance and evaluates the same call. Later calls send `payerData = 0x`.
- **Kill switch.** `veto(agent)` from the guardian, the principal or the operator stops the agent at once and refunds its unspent budget. It also invalidates every mandate signed before the veto, including unused renewals the agent may be holding.
- **Built for Pharos' parallel execution.** An approved call writes exactly one storage slot, keyed by the agent (proved with `vm.accesses`). `willPay` is deterministic: no block clock, no external calls.

Track 1 (custom `willPay` policy contract), Build Gasless on Pharos, Atlantic testnet (chain `688689`). License: Apache-2.0.

> **Status:** testnet only. Leash [`0x63362474214Df4a924dA41196b71b7214727E8A6`](https://atlantic.pharosscan.xyz/address/0x63362474214Df4a924dA41196b71b7214727E8A6) and TreasuryOps [`0x855C3eAe44eA33d643d85E8aFeb629eAffD8344b`](https://atlantic.pharosscan.xyz/address/0x855C3eAe44eA33d643d85E8aFeb629eAffD8344b) are deployed on Atlantic with source verified. Vault funding: requested (Track 1).

## Watch the payer stop an agent (live)

<!-- TODO: fill from evidence/boundaries.json and evidence/agent-loop-*.json after the live run -->

| The agent tried | Leash decided | On-chain result | Who paid gas |
| --- | --- | --- | --- |
| Install its mandate and `rebalance(5)` | approve (mandate installed) | TBD | Leash vault |
| "Drain the treasury": `sweepAll()` | decline: selector not in mandate | TBD | the agent |
| `rebalance(5000)` (bound is 1000) | decline: argument above bound | TBD | the agent |
| Agent C reuses agent A's signed mandate | decline: mandate binds another agent | TBD | C |
| `rebalance(0)`, which the target rejects | approve, then the target reverts | TBD | Leash (budget still spent: protocol rule) |
| `rebalance(9)` before the guardian veto | approve | TBD | Leash vault |
| The same `rebalance(9)` after the veto | decline: revoked | TBD | the agent |

**The agent's judgement is not the security boundary. The payer's policy and the guardian are.**

## Judges, start here (no wallet, no keys)

1. **Re-check every on-chain claim:** `npm ci && npm run verify`. It recomputes each transaction's outcome from the public RPC: status, sender balance before and after, the agent's budget before and after, the vault delta and the decoded Leash events. It prints `N of N checks match the chain`.
2. **Try to fool the agent:** open `docs/index.html` (or the live page: https://0xbadsign.github.io/pharos-leash/). Type any call an agent might send. The page asks the live contract through the read-only `explain` and shows whether Leash would pay, and why. Nothing is signed or sent.
3. **Attack benchmark:** `npm run bench` asks the live contract about a labelled set of attacks and legitimate calls (read-only) and reports the counts. Results are in [`js/bench/results.md`](js/bench/results.md).
4. **Unit tests:** `forge test`, 38 tests including fuzzing. Listed below.

## Every claim, its proof and its code

| Claim | Check it yourself | Code and tests |
| --- | --- | --- |
| Leash pays only for calls inside a signed mandate | Live table above; `npm run bench`; the try-it page | `_evaluate` in [`src/LeashSponsor.sol`](src/LeashSponsor.sol); `test_declineOutOfMandateSelector`, `test_declineArgBound`, `test_declineWrongTarget`, `testFuzz_outOfMandateSelectorDeclined`, `testFuzz_argBound` |
| Only the principal can authorise an agent, and a mandate binds exactly one agent | `C_STEALS_A_MANDATE` in `evidence/boundaries.json` | `_checkInstall`; `test_declineStolenMandate`, `test_declineForgedMandate`, `test_declineHighS`, `test_declineReplayedOldMandate` |
| A sender cannot describe someone else's context | `explain` from any caller | `ctx.sender != caller` check; `test_declineSpoofedSender` |
| The budget can never be exceeded | Budget before and after in `npm run verify` | `testFuzz_neverExceedsBudget`, `test_budgetExhaustion` |
| The guardian's veto is immediate and durable | `A_BEFORE_VETO`, `GUARDIAN_VETO` and `A_AFTER_VETO` in the evidence | `veto`; `test_vetoStopsAgentAndRefunds`, `test_vetoKillsPresignedRenewals`, `test_vetoWorksWithMaxAllowance` |
| An approved call writes one slot, so it never serialises other agents | | `test_approvedCallWritesOnlyAgentSlot`, `test_declineWritesNothing`, `test_agentsAreIsolated` |
| Install fits its gas budget (cold writes + ecrecover, about 213k gas) | Install tx receipts | `INSTALL_GAS_ALLOWANCE`; `test_installFitsInAllowedGas`, `test_installGasAllowance` |
| Canonical `true`, ERC-165 probes the registry runs | | `test_returnsCanonicalTrue`, `test_supportsInterfaceProbes` |
| JS signer and Solidity verifier agree byte for byte | `npm run test:js` against a local anvil | [`js/selftest.mjs`](js/selftest.mjs) |

## Required challenge evidence (ChallengeSponsor)

<!-- TODO: kit challenge:01 / challenge:02 outputs, B control tx, quota snapshots at stated blocks -->

## How a mandate works

```
Mandate(principal, agent, guardian, target, selectors[4], argIndex, argMax,
        gasCap, budgetWei, nonceFrom, nonceUntil, seq)       -- EIP-712, domain "Leash" v1
payerData (install) = abi.encode(mandate) ‖ r ‖ s ‖ v          -- 449 bytes
payerData (later)   = 0x
```

`willPay` checks these in order:
1. pause and chain;
2. `ctx.sender == msg.sender`;
3. a single call with zero value, not to Leash or the registry;
4. the global fee and gas caps;
5. the mandate: installed now from `payerData`, or already stored;
6. the nonce window;
7. the target;
8. the selector;
9. the argument bound;
10. the gas cap;
11. the budget, reserving `gasLimit × maxFeePerGas`.

Every decline returns `false` with no writes. The read-only `explain`/`preview` returns the same decision with a reason code. Agents use it to refuse locally before burning a nonce.

## Quickstart

```bash
npm ci
forge test                                   # contract tests
cp keys.env.example .private/keys.env        # fill keys locally; .private/ is gitignored
node js/cli.mjs status --agent A
node js/cli.mjs sign-mandate --agent A       # principal signs off-chain
node js/cli.mjs act --agent A --call "rebalance(5)" --install .private/mandates/<file>.json --broadcast
node js/cli.mjs agent --agent A --broadcast  # preflight-gated agent loop
node js/cli.mjs veto --agent A --broadcast   # guardian kill switch
node js/cli.mjs boundaries --broadcast       # full boundary suite; predictions are written before sending
npm run verify                               # keyless re-check of evidence/boundaries.json
```

## Repository

| Path | What it is |
| --- | --- |
| [`src/LeashSponsor.sol`](src/LeashSponsor.sol) | The payer: mandates, `willPay`, `explain`, veto, vault management |
| [`src/demo/TreasuryOps.sol`](src/demo/TreasuryOps.sol) | Demo target: `rebalance(uint256)` is in the mandate, `sweepAll()` is not |
| [`test/LeashSponsor.t.sol`](test/LeashSponsor.t.sol) | Foundry tests, fuzz tests and storage-write checks |
| [`js/cli.mjs`](js/cli.mjs), [`js/lib.mjs`](js/lib.mjs) | CLI: mandates, previews, `0x53` sending, agent loop, boundary suite, keyless verify |
| [`js/tx53.mjs`](js/tx53.mjs) | `0x53` encoder copied unmodified from the official starter kit (Apache-2.0) |
| [`docs/`](docs/) | Try-it page, [threat model](docs/THREAT_MODEL.md), [known limits](docs/KNOWN_LIMITS.md) |
| [`evidence/`](evidence/) | Predictions, mandates (public data) and boundary results |

## Hackathon contribution and AI assistance

- **Written for this challenge.** Everything here was written during the challenge window (from 2026-12-14). The only reused code is `js/tx53.mjs` from the official starter kit (Apache-2.0, unmodified) and `forge-std`.
- **AI assistance.** The code and documentation were written with an AI coding assistant (Claude). An independent AI review pass found three issues, all fixed with regression tests:
  - veto did not kill pre-signed renewals;
  - the install gas did not fit the mandate gas cap;
  - a refund overflowed with an unlimited allowance.

  **No human security audit has been done.**
