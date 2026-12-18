#!/usr/bin/env bash
# Refuse release unless every program ELF is deployable on the cluster behind RPC_URL.
#
# Usage: sbpf-gate.sh <rpc-url> <program.so>...
#
# Mirrors the loader's deployment rule in Agave v4.5.0 and v4.5.1 (identical in both):
#   syscalls/src/lib.rs:331-337          min = V3 if disable_sbpf_v0_execution && !reenable_sbpf_v0_execution, else V0; max = V3
#   program-runtime/src/deploy.rs:26-34  deployment raises min to V3 if disable_sbpf_v0_v1_v2_deployment
#   solana-sbpf 0.27.0 src/elf.rs:1306-1321  version = e_flags: 0..4 -> V0..V4, else Reserved
#   solana-sbpf 0.27.0 src/elf.rs:517 and :842  e_machine: EM_BPF for v3 (strict parser), EM_BPF or EM_SBPF below
# Any other cluster version fails: the rule must be re-checked against that release first.
# Feature state is read at finalized commitment; any lookup error fails closed.
set -euo pipefail

SUPPORTED_VERSIONS="4.5.0 4.5.1"
FEATURE_PROGRAM=Feature111111111111111111111111111111111111
DISABLE_V0_EXECUTION=TestFeature11111111111111111111111111111111
REENABLE_V0_EXECUTION=TestFeature21111111111111111111111111111111
DISABLE_V0_V1_V2_DEPLOYMENT=B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g

fail() {
  echo "sbpf-gate: $*" >&2
  exit 1
}

[ "$#" -ge 2 ] || fail "usage: sbpf-gate.sh <rpc-url> <program.so>..."
rpc_url=$1
shift

rpc() {
  local response
  response=$(curl -sS --fail --max-time 30 -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" "$rpc_url") ||
    fail "$1 request failed"
  jq -e 'has("result") and (has("error") | not)' >/dev/null <<<"$response" 2>/dev/null ||
    fail "$1 returned no result"
  jq -c .result <<<"$response"
}

version=$(rpc getVersion '[]' | jq -r '."solana-core" // empty')
case " $SUPPORTED_VERSIONS " in
  *" $version "*) ;;
  *) fail "cluster runs solana-core '${version}', the mirrored loader rule covers only: $SUPPORTED_VERSIONS" ;;
esac

accounts=$(rpc getMultipleAccounts \
  "[[\"$DISABLE_V0_EXECUTION\",\"$REENABLE_V0_EXECUTION\",\"$DISABLE_V0_V1_V2_DEPLOYMENT\"],{\"encoding\":\"base64\",\"commitment\":\"finalized\"}]")
jq -e '(.context.slot | type == "number") and (.value | type == "array" and length == 3)' >/dev/null <<<"$accounts" ||
  fail "getMultipleAccounts returned a malformed value"

# A feature is active when its account is owned by the feature program and its data, the
# bincode `Feature { activated_at: Option<u64> }` of at least 9 bytes, holds Some.
active() {
  local account owner bytes
  account=$(jq -c ".value[$1]" <<<"$accounts")
  [ "$account" = null ] && { echo 0; return; }
  owner=$(jq -r '.owner // empty' <<<"$account")
  [ "$owner" = "$FEATURE_PROGRAM" ] || fail "feature account $1 has owner '$owner'"
  jq -e '.data | type == "array" and length == 2 and .[1] == "base64" and (.[0] | type == "string")' \
    >/dev/null <<<"$account" || fail "feature account $1 data is not base64"
  bytes=$(jq -r '.data[0]' <<<"$account" | base64 -d 2>/dev/null | od -An -tu1 -v | tr -s ' \n' ' ') ||
    fail "feature account $1 data does not decode"
  read -r -a bytes <<<"$bytes"
  [ "${#bytes[@]}" -ge 9 ] || fail "feature account $1 data is ${#bytes[@]} bytes, a Feature needs 9"
  case "${bytes[0]}" in
    1) echo 1 ;;
    0) echo 0 ;;
    *) fail "feature account $1 has Option tag ${bytes[0]}" ;;
  esac
}

disable_execution=$(active 0)
reenable_execution=$(active 1)
disable_deployment=$(active 2)

min=0
if [ "$disable_execution" = 1 ] && [ "$reenable_execution" = 0 ]; then min=3; fi
if [ "$disable_deployment" = 1 ]; then min=3; fi
max=3
echo "sbpf-gate: solana-core $version deploys sBPF v$min..v$max"

for so in "$@"; do
  [ -f "$so" ] || fail "$so: missing"
  [ "$(od -An -tx1 -N4 "$so" | tr -d ' \n')" = 7f454c46 ] || fail "$so: not an ELF"
  flags=$(od -An -tu4 -j48 -N4 "$so" | tr -d ' \n')
  machine=$(od -An -tu2 -j18 -N2 "$so" | tr -d ' \n')
  [ -n "$flags" ] && [ -n "$machine" ] || fail "$so: truncated ELF header"
  if [ "$flags" -gt 4 ]; then
    fail "$so: sBPF version is Reserved (e_flags $flags)"
  fi
  if [ "$flags" -lt "$min" ] || [ "$flags" -gt "$max" ]; then
    fail "$so: sBPF v$flags is not deployable (cluster accepts v$min..v$max)"
  fi
  if [ "$flags" -ge 3 ]; then
    [ "$machine" = 247 ] || fail "$so: sBPF v$flags needs e_machine EM_BPF (247), found $machine"
  else
    [ "$machine" = 247 ] || [ "$machine" = 263 ] || fail "$so: e_machine $machine is neither EM_BPF nor EM_SBPF"
  fi
  echo "sbpf-gate: $(basename "$so") sBPF v$flags ok"
done
