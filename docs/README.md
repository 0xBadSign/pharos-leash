# Leash judge page (GitHub Pages from `/docs`)

Static, read-only page: `index.html` + `app.js` (UI) + `leash-core.js` (RPC client, ABI, attack presets, JS model of
the policy) + `vendor/ethers-6.17.0.umd.min.js`. No build step, no wallet. The RPC client refuses every method except
`eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_call`, `eth_getCode` and `eth_getTransactionCount`.

## Configuration

`config.json` is the published config (`rpc`, `chainId`, `leash`, `treasuryOps`, `registry`, `explorer`,
`knownAgents` A/B/C, optional `samplePayerData`). Fill in `leash`, `treasuryOps` and the agent addresses after the
Atlantic deployment, then copy the same JSON into the `config-fallback` block at the bottom of `index.html`
(used when the page is opened from disk, where browsers block `fetch` of local files).
`node js/judge-check.mjs` fails if the two copies differ.

Overrides, in order: `?config=<file>.json`, values saved with the "Connection" form (localStorage), then
`?rpc=`, `?leash=`, `?ops=`. `?reset` ignores saved values. `?autorun=bench` runs the benchmark for the first
known agent on load and sets `<body data-bench="matches/total">` (used for headless checks).

## CORS

Checked 2026-12-14 with `curl -X OPTIONS -H "Origin: https://example.github.io" https://atlantic.dplabs-internal.com`
and a POST with `Origin: null`: the RPC answers `Access-Control-Allow-Origin` with the request origin (including
`null`, which is what `file://` pages send), `Access-Control-Allow-Headers: *`, methods `POST,GET,OPTIONS`.
So the page works from GitHub Pages and from disk. Fallback if a network blocks it: paste another RPC URL in
"Connection" or pass `?rpc=`. The public RPC allows about 500 requests per 5 minutes; loading the page costs about 10
requests and one benchmark about 25.

## Local test against anvil

```
anvil --chain-id 688689
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --mnemonics "test test test test test test test test test test test junk" --mnemonic-indexes 0 \
  --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
node js/local-demo.mjs                        # agents A (active), B (vetoed), C (none) -> docs/config.local.json
node js/judge-check.mjs docs/config.local.json
node js/serve-docs.mjs 8080                   # open http://127.0.0.1:8080/?config=config.local.json
```

`script/local-judge.sh` runs the first four steps in one go (`ANVIL_PORT=8547` to use another port,
`KEEP_ANVIL=1` to leave its anvil running, `USE_RUNNING_ANVIL=1` to reuse one; it only stops the anvil it started).
For a non-default port also pass `LOCAL_RPC_URL=http://127.0.0.1:<port>` to `js/local-demo.mjs`.
`docs/config.local.json` is gitignored.

## Reason coverage

On the local chain the benchmark makes the live contract return 20 of the 24 reasons, each matched by the JS model:
OK, SENDER_MISMATCH, NOT_SINGLE_CALL, NONZERO_VALUE, SELF_TARGET, FEE_CAP, GLOBAL_GAS_CAP, NO_MANDATE, REVOKED,
BAD_PAYER_DATA, BAD_MANDATE, WRONG_AGENT, STALE_SEQ, BAD_SIGNATURE, NONCE_WINDOW, WRONG_TARGET, SELECTOR, ARG_MISSING,
ARG_BOUND and GAS_CAP. PAUSED, WRONG_CHAIN, NO_ALLOWANCE and BUDGET need operator state or a context the presets do
not build; they are covered by the Foundry tests in `test/LeashSponsor.t.sol`. A malformed mandate encoding makes
`explain` revert; the page reports that as a revert (a decline for a real 0x53 transaction), and transport failures
(timeouts, HTTP 429) are shown as errors, never as a verdict.
