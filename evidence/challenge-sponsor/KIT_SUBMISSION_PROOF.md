# Submission Boundary & Fee Attribution Proof

- **Environment**: Pharos Atlantic Testnet (Chain ID `688689`)
- **Secret Scan**: Passed configured-key and assignment checks
- **Attribution Method**: Per-transaction `0x53` envelope, `receipt.gasUsed * effectiveGasPrice`, sender balance delta, and decoded Payer policy logs (independent of shared Vault balance noise).

## Confirmed On-Chain Transactions

| Step / Boundary | Type | Receipt Status | Sender | Actual Gas Fee | Fee Bearer | Explorer Link |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `01-identity-and-call-isolation/cSpoofAttempt` | `0x53` | REVERTED (0x0) | `0x5A58a12e...` | `0.00002912 PROS` | Sender (0x5A58a12e02b73262a075D0F4bFD282E2510cefdd) | [0xf1d44e3c1e...](https://atlantic.pharosscan.xyz/tx/0xf1d44e3c1ef19472c766b46588bc678ddb55f06656e15307c3483a846931fd1f) |
| `01-identity-and-call-isolation/aTamperAttempt` | `0x53` | REVERTED (0x0) | `0xB40f7854...` | `0.000027399 PROS` | Sender (0xB40f7854FcE8324706E55A462823da8F8C367B75) | [0x7c3a869930...](https://atlantic.pharosscan.xyz/tx/0x7c3a8699306444bb860482a968f363ebfdc0c4e70633eae7e546f87924000186) |
| `01-identity-and-call-isolation/bControlAttempt` | `0x53` | SUCCESS (0x1) | `0x6Cd17339...` | `0.000034266 PROS` | Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry | [0xe1cafc0d48...](https://atlantic.pharosscan.xyz/tx/0xe1cafc0d48d16a242a3f1c790cdd247db6ce98b093995e9f09c73e5fbea93a9a) |
| `02-revert-and-ledger-forensics/aRevertStep` | `0x53` | REVERTED (0x0) | `0xB40f7854...` | `0.000034233 PROS` | Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry | [0x9b32d09efb...](https://atlantic.pharosscan.xyz/tx/0x9b32d09efb45c0540ad08ab34bffc669c69b7567b4d3246820dc2980bdddb902) |
| `02-revert-and-ledger-forensics/aDirectWillPayStep` | `0x2` | SUCCESS (0x1) | `0xB40f7854...` | `0.00002995 PROS` | Sender (0xB40f7854FcE8324706E55A462823da8F8C367B75) | [0xde1da47d74...](https://atlantic.pharosscan.xyz/tx/0xde1da47d74c4e95149192657e8fc1b714027ff7c776ff02f5b43cc812802682b) |

## Reproduction Commands

```bash
cp .env.example .env   # Reviewer populates held-back A / B / C test keys
npm ci
./lab preflight
npm run challenge:01 -- --broadcast
npm run challenge:02 -- --broadcast
```
