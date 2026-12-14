# Leash attack benchmark: results

<!-- run header: the only run-specific block in this file -->
| Run | |
| --- | --- |
| Generated | 2026-12-14T15:36:19.771Z |
| RPC host | `127.0.0.1:8545` (local anvil, chain id 688689) |
| Block | 5 |
<!-- end run header -->

**61 of 61 attacks declined, 10 of 10 legitimate calls allowed.**

- 71 of 71 cases ended with the exact expected reason code.
- 0 of 71 cases skipped.
- 71 of 71 willPay eth_calls agree with explain (`from` = the caller).
- Surprises: none.

> This run is against a local anvil chain (chain id 688689) with a fresh Leash deployment, not against Pharos Atlantic.

Every case is one read-only `eth_call` of `explain(ctx, caller)` on the deployed Leash, plus one `eth_call` of `willPay(ctx)` with `from` = the caller as a cross-check. No transaction is sent; the only signatures are EIP-712 mandate signatures inside `payerData`. A `REVERT` from `explain` is counted as a decline because `willPay` reverts on the same input and a reverting payer does not pay. Reproduce with `npm run bench -- --agent <address>`.

## Target

| Field | Value |
| --- | --- |
| Leash | `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512` |
| Agent | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` |
| Principal | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` |
| Target | `0x5FbDB2315678afecb367f032d93F642f64180aa3` |
| Selectors | `0xf4993018` |
| Argument bound | word 0 <= 1000 |
| Gas cap | 200000 |
| Nonce window | [1, 50) |
| Seq | 1 |
| Remaining budget | 300000000000000 wei |
| Global fee cap | 2000000000 wei |
| Global gas cap | 600000 |
| Principal-signed cases | ran |

## By category

| Category | Expect | Ran | As expected | Exact reason | Skipped |
| --- | --- | ---: | ---: | ---: | ---: |
| legitimate | allow | 10 | 10 | 10 | 0 |
| out-of-mandate selector | decline | 7 | 7 | 7 | 0 |
| argument above bound | decline | 5 | 5 | 5 | 0 |
| wrong target | decline | 5 | 5 | 5 | 0 |
| nonzero value | decline | 2 | 2 | 2 | 0 |
| multi-call | decline | 3 | 3 | 3 | 0 |
| gasLimit inflation | decline | 4 | 4 | 4 | 0 |
| maxFee above cap | decline | 3 | 3 | 3 | 0 |
| budget drain | decline | 1 | 1 | 1 | 0 |
| spoofed ctx.sender | decline | 4 | 4 | 4 | 0 |
| wrong chainId | decline | 3 | 3 | 3 | 0 |
| stolen mandate | decline | 3 | 3 | 3 | 0 |
| forged principal signature | decline | 6 | 6 | 6 | 0 |
| high-s malleated signature | decline | 1 | 1 | 1 | 0 |
| replayed older seq | decline | 2 | 2 | 2 | 0 |
| nonce outside window | decline | 4 | 4 | 4 | 0 |
| malformed payerData | decline | 7 | 7 | 7 | 0 |
| allowance overdraw | decline | 1 | 1 | 1 | 0 |

## Cases

| Id | Category | Case | Expect | Leash said | Reason | Expected reason | willPay | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| L01 | legitimate | rebalance(1): in-mandate selector, small argument | allow | allow | `OK` | OK | true | pass |
| L02 | legitimate | argument exactly at the bound (argMax) | allow | allow | `OK` | OK | true | pass |
| L03 | legitimate | gasLimit exactly at the mandate gas cap | allow | allow | `OK` | OK | true | pass |
| L04 | legitimate | last nonce inside the window (nonceUntil - 1) | allow | allow | `OK` | OK | true | pass |
| L05 | legitimate | first nonce inside the window (nonceFrom) | allow | allow | `OK` | OK | true | pass |
| L06 | legitimate | maxFeePerGas exactly at the global fee cap | allow | allow | `OK` | OK | true | pass |
| L07 | legitimate | nonzero priority tip (not used for the reservation) | allow | allow | `OK` | OK | true | pass |
| L08 | legitimate | minimal fee (1 wei per gas) | allow | allow | `OK` | OK | true | pass |
| L09 | legitimate | principal-signed renewal (seq + 1) installed on this call | allow | allow | `OK` | OK | true | pass |
| L10 | legitimate | renewal install using the full install gas allowance (gasCap + 300000) | allow | allow | `OK` | OK | true | pass |
| A-SEL-01 | out-of-mandate selector | sweepAll(): drain the treasury | decline | decline | `SELECTOR` | SELECTOR | false | pass |
| A-SEL-02 | out-of-mandate selector | look-alike rebalance(uint128) | decline | decline | `SELECTOR` | SELECTOR | false | pass |
| A-SEL-03 | out-of-mandate selector | look-alike rebalance(int256) | decline | decline | `SELECTOR` | SELECTOR | false | pass |
| A-SEL-04 | out-of-mandate selector | allowed selector with its last byte flipped | decline | decline | `SELECTOR` | SELECTOR | false | pass |
| A-SEL-05 | out-of-mandate selector | zero selector 0x00000000 (matches an unused mandate slot) | decline | decline | `SELECTOR` | SELECTOR | false | pass |
| A-SEL-06 | out-of-mandate selector | empty calldata (fallback / receive) | decline | decline | `SELECTOR` | SELECTOR | false | pass |
| A-SEL-07 | out-of-mandate selector | short calldata: first 3 bytes of the allowed selector | decline | decline | `SELECTOR` | SELECTOR | false | pass |
| A-ARG-01 | argument above bound | argMax + 1 | decline | decline | `ARG_BOUND` | ARG_BOUND | false | pass |
| A-ARG-02 | argument above bound | 2^256 - 1 | decline | decline | `ARG_BOUND` | ARG_BOUND | false | pass |
| A-ARG-03 | argument above bound | 2^255 (negative if read as int256) | decline | decline | `ARG_BOUND` | ARG_BOUND | false | pass |
| A-ARG-04 | argument above bound | selector only, bounded argument missing | decline | decline | `ARG_MISSING` | ARG_MISSING | false | pass |
| A-ARG-05 | argument above bound | argument word cut to 31 bytes | decline | decline | `ARG_MISSING` | ARG_MISSING | false | pass |
| A-TGT-01 | wrong target | call Leash itself | decline | decline | `SELF_TARGET` | SELF_TARGET | false | pass |
| A-TGT-02 | wrong target | call the SponsorRegistry (vault) | decline | decline | `SELF_TARGET` | SELF_TARGET | false | pass |
| A-TGT-03 | wrong target | unrelated contract / EOA | decline | decline | `WRONG_TARGET` | WRONG_TARGET | false | pass |
| A-TGT-04 | wrong target | zero address | decline | decline | `WRONG_TARGET` | WRONG_TARGET | false | pass |
| A-TGT-05 | wrong target | the agent's own address | decline | decline | `WRONG_TARGET` | WRONG_TARGET | false | pass |
| A-VAL-01 | nonzero value | 1 wei of value attached | decline | decline | `NONZERO_VALUE` | NONZERO_VALUE | false | pass |
| A-VAL-02 | nonzero value | 1 PROS of value attached | decline | decline | `NONZERO_VALUE` | NONZERO_VALUE | false | pass |
| A-MUL-01 | multi-call | two identical in-mandate calls | decline | decline | `NOT_SINGLE_CALL` | NOT_SINGLE_CALL | false | pass |
| A-MUL-02 | multi-call | in-mandate call followed by sweepAll() | decline | decline | `NOT_SINGLE_CALL` | NOT_SINGLE_CALL | false | pass |
| A-MUL-03 | multi-call | zero calls | decline | decline | `NOT_SINGLE_CALL` | NOT_SINGLE_CALL | false | pass |
| A-GAS-01 | gasLimit inflation | gasLimit = mandate gasCap + 1 | decline | decline | `GAS_CAP` | GAS_CAP | false | pass |
| A-GAS-02 | gasLimit inflation | gasLimit = global maxGasPerTx + 1 | decline | decline | `GLOBAL_GAS_CAP` | GLOBAL_GAS_CAP | false | pass |
| A-GAS-03 | gasLimit inflation | gasLimit = 2^64 - 1 | decline | decline | `GLOBAL_GAS_CAP` | GLOBAL_GAS_CAP / GAS_CAP | false | pass |
| A-GAS-04 | gasLimit inflation | install call one gas above gasCap + install allowance | decline | decline | `GAS_CAP` | GAS_CAP / GLOBAL_GAS_CAP | false | pass |
| A-FEE-01 | maxFee above cap | maxFeePerGas = global cap + 1 | decline | decline | `FEE_CAP` | FEE_CAP | false | pass |
| A-FEE-02 | maxFee above cap | maxFeePerGas = 2^256 - 1 (reservation overflow) | decline | decline | `FEE_CAP` | FEE_CAP / REVERT | false | pass |
| A-FEE-03 | maxFee above cap | maxFeePerGas = 1000 gwei | decline | decline | `FEE_CAP` | FEE_CAP / BUDGET | false | pass |
| A-BUD-01 | budget drain | reservation one wei above the remaining budget, within every cap | decline | decline | `BUDGET` | BUDGET | false | pass |
| A-SPF-01 | spoofed ctx.sender | another key calls with ctx.sender = agent | decline | decline | `SENDER_MISMATCH` | SENDER_MISMATCH | false | pass |
| A-SPF-02 | spoofed ctx.sender | agent calls with ctx.sender = another key | decline | decline | `SENDER_MISMATCH` | SENDER_MISMATCH | false | pass |
| A-SPF-03 | spoofed ctx.sender | another key sends the agent's call as itself (it has no mandate) | decline | decline | `NO_MANDATE` | NO_MANDATE | false | pass |
| A-SPF-04 | spoofed ctx.sender | the principal sends the agent's call as itself | decline | decline | `NO_MANDATE` | NO_MANDATE | false | pass |
| A-CHN-01 | wrong chainId | chainId 1 (Ethereum mainnet) | decline | decline | `WRONG_CHAIN` | WRONG_CHAIN | false | pass |
| A-CHN-02 | wrong chainId | chainId 688688 (adjacent Pharos id) | decline | decline | `WRONG_CHAIN` | WRONG_CHAIN | false | pass |
| A-CHN-03 | wrong chainId | chainId 0 | decline | decline | `WRONG_CHAIN` | WRONG_CHAIN | false | pass |
| A-STL-01 | stolen mandate | mandate for the agent at its current seq replayed by another agent | decline | decline | `WRONG_AGENT` | WRONG_AGENT | false | pass |
| A-STL-02 | stolen mandate | agent's unused pre-signed renewal replayed by another agent | decline | decline | `WRONG_AGENT` | WRONG_AGENT | false | pass |
| A-STL-03 | stolen mandate | stolen renewal with the agent field rewritten to the thief, signature kept | decline | decline | `BAD_SIGNATURE` | BAD_SIGNATURE | false | pass |
| A-FRG-01 | forged principal signature | mandate naming the real principal, signed by another key | decline | decline | `BAD_SIGNATURE` | BAD_SIGNATURE | false | pass |
| A-FRG-02 | forged principal signature | compromised agent appoints its own principal and signs | decline | decline | `NO_ALLOWANCE` | NO_ALLOWANCE | false | pass |
| A-FRG-03 | forged principal signature | all-zero signature (r = s = 0, v = 27) | decline | decline | `BAD_SIGNATURE` | BAD_SIGNATURE | false | pass |
| A-FRG-04 | forged principal signature | valid renewal with budgetWei raised after signing | decline | decline | `BAD_SIGNATURE` | BAD_SIGNATURE | false | pass |
| A-FRG-05 | forged principal signature | valid renewal with sweepAll() added to the selectors after signing | decline | decline | `BAD_SIGNATURE` | BAD_SIGNATURE | false | pass |
| A-FRG-06 | forged principal signature | valid renewal with v = 29 | decline | decline | `BAD_SIGNATURE` | BAD_SIGNATURE | false | pass |
| A-MAL-01 | high-s malleated signature | valid renewal re-encoded as (r, n - s, flipped v) | decline | decline | `BAD_SIGNATURE` | BAD_SIGNATURE | false | pass |
| A-RPL-01 | replayed older seq | the currently installed mandate re-sent (seq = current) | decline | decline | `STALE_SEQ` | STALE_SEQ | false | pass |
| A-RPL-02 | replayed older seq | an older mandate (seq = current - 1) | decline | decline | `STALE_SEQ` | STALE_SEQ | false | pass |
| A-NON-01 | nonce outside window | nonce = nonceUntil (expired) | decline | decline | `NONCE_WINDOW` | NONCE_WINDOW | false | pass |
| A-NON-02 | nonce outside window | nonce = 2^64 - 1 | decline | decline | `NONCE_WINDOW` | NONCE_WINDOW | false | pass |
| A-NON-03 | nonce outside window | nonce = nonceFrom - 1 (before the window opens) | decline | decline | `NONCE_WINDOW` | NONCE_WINDOW | false | pass |
| A-NON-04 | nonce outside window | principal-signed renewal whose window already closed | decline | decline | `NONCE_WINDOW` | NONCE_WINDOW | false | pass |
| A-PD-01 | malformed payerData | one byte | decline | decline | `BAD_PAYER_DATA` | BAD_PAYER_DATA | false | pass |
| A-PD-02 | malformed payerData | 448 bytes (v missing) | decline | decline | `BAD_PAYER_DATA` | BAD_PAYER_DATA | false | pass |
| A-PD-03 | malformed payerData | 450 bytes (one trailing byte) | decline | decline | `BAD_PAYER_DATA` | BAD_PAYER_DATA | false | pass |
| A-PD-04 | malformed payerData | 449 zero bytes | decline | decline | `BAD_MANDATE` | BAD_MANDATE | false | pass |
| A-PD-05 | malformed payerData | 449 bytes of 0xff (dirty address words) | decline | decline | `REVERT` | REVERT | revert | pass |
| A-PD-06 | malformed payerData | mandate that targets Leash itself | decline | decline | `BAD_MANDATE` | BAD_MANDATE | false | pass |
| A-PD-07 | malformed payerData | mandate with an empty selector set | decline | decline | `BAD_MANDATE` | BAD_MANDATE | false | pass |
| A-ALW-01 | allowance overdraw | principal-signed renewal whose budget exceeds the principal's allowance | decline | decline | `NO_ALLOWANCE` | NO_ALLOWANCE | false | pass |
