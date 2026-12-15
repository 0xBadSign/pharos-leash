# Leash roadmap: v2 contract changes

## v2 contract changes we deliberately did not redeploy during the challenge

The deployed Leash ([`0x6336…E8A6`](https://atlantic.pharosscan.xyz/address/0x63362474214Df4a924dA41196b71b7214727E8A6))
holds the organiser-locked Track 1 vault and the live evidence points at it. Redeploying would mean a new vault
lock and fresh evidence close to the deadline, so the review findings
([THREAT_MODEL.md](THREAT_MODEL.md#review-findings-l-01-to-l-08)) are mitigated off-chain for now. These are the
contract changes for a v2. Each keeps the two properties `willPay` is built on: an approved ordinary call writes
one slot keyed by the agent, and `willPay` reads no block clock and makes no external call.

### 1. Veto at `seq == 0` and a principal revoke registry (L-01, L-08)

Today `veto` reverts `NotActive` for an agent that never installed a mandate, so a principal cannot cancel a
mandate it has signed but the agent has not used yet. v2 adds `revokeBelow[principal][agent]`, which the
principal (or the operator) can raise at any time, and `_checkInstall` declines any mandate with
`seq <= revokeBelow`. This covers unused mandates and also closes L-08, because the floor is an explicit value
rather than a fixed `2^32` jump. **Storage and determinism:** one extra slot, read only at install and written
only by the revoke call; ordinary calls do not touch it. No clock involved.

### 2. Per-selector argument bounds and a calldata length check (L-02)

v2 replaces the single `argIndex`/`argMax` with one `(argIndex, argMax, dataLength)` entry per selector, and
declines a call whose calldata length is not exactly the expected one for its selector (or not within a declared
range for dynamic arguments). Padding a short-argument selector then no longer helps. **Storage and
determinism:** the mandate grows (a new EIP-712 type and domain version, longer `payerData`, more install gas
for the extra cold slots). Ordinary calls read more of the agent's own slots but still write only
`remainingWei`. Pure calldata checks, deterministic.

### 3. Frozen-principal flag (L-03)

v2 adds `frozen[principal]`, set by the operator. A frozen principal's mandates cannot be installed, and veto
refunds for its agents go to an operator-controlled reserve instead of its allowance, so an attacker holding the
principal key cannot re-credit itself. One call replaces the pause/veto/zero/unpause runbook. **Storage and
determinism:** one slot per principal, read at install and on veto. If ordinary calls also check it (to stop
installed agents at once), that adds one read of a slot shared by the principal's agents; reads do not create
write conflicts, so parallelism is unchanged.

### 4. Priority-fee cap (L-05)

v2 adds `maxPriorityFeePerGasCap` and declines when `ctx.effectivePriorityFeePerGas` is above it (0 by default).
This stops a budget from being routed to the block producer as tips when the registry cap is above the base
fee. **Storage and determinism:** one global config slot, read only; written only by the operator.

### 5. Nonce-bucket rate limit in the same slot as `remainingWei`

`willPay` cannot read time, so a v2 rate limit counts in agent nonces: at most `K` sponsored calls per bucket of
`N` agent nonces. The bucket index and counter are packed next to `remainingWei` (for example `uint128`
remaining, `uint64` bucket, `uint64` count). It bounds the share of an agent's transactions that are sponsored,
not calls per second; a real time limit needs a clock `willPay` is not allowed to read. **Storage and
determinism:** the approved call still writes exactly one slot, because the counters share it with
`remainingWei`. The current layout packs `remainingWei` with `selectors`, so v2 needs a new layout.

### 6. Revert strikes

The idea: stop paying for an agent whose sponsored calls keep reverting. A payer cannot do this alone. `willPay`
runs before the target call and the protocol has no post-execution hook, so Leash never sees whether the call
succeeded. v2 would add `strike(agent)`, callable by the guardian (fed by an off-chain watcher of receipts), that
counts strikes and sets `active = false` at a threshold. Letting the target report reverts is not possible for
the same reason (a reverting frame cannot write). **Storage and determinism:** strikes live in the agent's
own slots and are written only by the guardian's ordinary transaction, never by `willPay`.

### 7. Guardian pinning on renewals (T12, L-04)

Today a renewal can name a different or zero guardian, and because `willPay` can be called directly with any
`ctx.nonce`, a pre-signed renewal can be installed at once (L-04). v2 makes `_checkInstall` require
`m.guardian == l.guardian` while a mandate is active, unless the mandate sets an explicit `guardianChange` flag
that the current guardian must also sign. A not-before guard on `nonceFrom` is not a fix: a direct call can
present any nonce, and `willPay` cannot tell a direct call from the protocol's call. **Storage and
determinism:** reads the agent's existing guardian slot at install only; a second signature costs one more
`ecrecover` at install.
