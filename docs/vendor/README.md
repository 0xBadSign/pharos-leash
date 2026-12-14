# Vendored dependencies

| File | Package | Version | License | Source |
| --- | --- | --- | --- | --- |
| `ethers-6.17.0.umd.min.js` | [ethers](https://github.com/ethers-io/ethers.js) | 6.17.0 | MIT (see `ethers-LICENSE.md`) | `node_modules/ethers/dist/ethers.umd.min.js` from the npm package pinned in `package.json` |

SHA-256 of `ethers-6.17.0.umd.min.js`:

```
532950515fd29ae9f7a21ceb2b68100815024d7944c3d5a92246d5b900bd703b
```

Re-check after `npm ci`:

```
sha256sum node_modules/ethers/dist/ethers.umd.min.js docs/vendor/ethers-6.17.0.umd.min.js
```

The judge page uses ethers only for ABI encoding/decoding, EIP-712 hashing and signature recovery.
All network traffic is plain JSON-RPC `fetch` calls made by `docs/leash-core.js` (read-only methods only).
