#!/usr/bin/env bash
# Local end-to-end check of the judge page logic against anvil (chain id 688689). No secrets: the deployer
# is account 0 of the public anvil development mnemonic.
#   bash script/local-judge.sh            # start anvil, deploy, prepare agents A/B/C, run js/judge-check.mjs
#   KEEP_ANVIL=1 bash script/local-judge.sh         # leave anvil running so docs/ can be served against it
#   USE_RUNNING_ANVIL=1 bash script/local-judge.sh  # use an anvil --chain-id 688689 that is already running
#   ANVIL_PORT=8547 bash script/local-judge.sh      # pick another port (default 8545)
# Only the anvil this script started is stopped; other anvil nodes on the machine are left alone.
set -euo pipefail
cd "$(dirname "$0")/.."
FOUNDRY="${FOUNDRY_BIN:-$HOME/.foundry/bin}"
DEV_MNEMONIC="test test test test test test test test test test test junk"
PORT="${ANVIL_PORT:-8545}"
RPC="http://127.0.0.1:$PORT"
export LOCAL_RPC_URL="$RPC"

rpc_up() {
  curl -s -o /dev/null -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC"
}

ANVIL_PID=""
if [ -z "${USE_RUNNING_ANVIL:-}" ]; then
  if rpc_up; then
    echo "something is already listening on $RPC; stop it, set ANVIL_PORT, or set USE_RUNNING_ANVIL=1" >&2
    exit 1
  fi
  "$FOUNDRY/anvil" --chain-id 688689 --port "$PORT" >/tmp/leash-anvil.log 2>&1 &
  ANVIL_PID=$!
fi
cleanup() {
  if [ -n "$ANVIL_PID" ] && [ -z "${KEEP_ANVIL:-}" ]; then kill "$ANVIL_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT
for _ in $(seq 1 30); do rpc_up && break; sleep 0.5; done

"$FOUNDRY/forge" script script/Deploy.s.sol --rpc-url "$RPC" --broadcast \
  --mnemonics "$DEV_MNEMONIC" --mnemonic-indexes 0 --sender 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 2>&1 \
  | grep -E "TreasuryOps|LeashSponsor|Error" || true

node js/local-demo.mjs
node js/judge-check.mjs docs/config.local.json
