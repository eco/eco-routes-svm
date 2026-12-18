#!/usr/bin/env bash
#
# Builds released programs for both clusters with `solana-verify build` in the pinned image,
# the build that `solana-verify verify-from-repo --base-image "$VERIFY_IMAGE"` reproduces.
# Writes <out-dir>/<cluster>/<program>.so. Since SIMD-0500 the loader deploys only sBPF v3, so
# every program is built `--arch v3`; verify-from-repo in deploy-step.sh passes the same flag.
#
# Usage: VERIFY_IMAGE=<image@sha256:...> scripts/verifiable-build.sh <out-dir> <program>...
set -euo pipefail

: "${VERIFY_IMAGE:?VERIFY_IMAGE must be set}"
out_dir=${1:?usage: verifiable-build.sh <out-dir> <program>...}
shift
[ "$#" -gt 0 ] || { echo "usage: verifiable-build.sh <out-dir> <program>..." >&2; exit 1; }

for cluster in mainnet devnet; do
  features=()
  if [ "$cluster" = mainnet ]; then
    features=(-- --features mainnet)
  fi
  mkdir -p "${out_dir}/${cluster}"
  for program in "$@"; do
    solana-verify build --base-image "$VERIFY_IMAGE" --library-name "$program" --arch v3 ${features[@]+"${features[@]}"}
    cp "target/deploy/${program}.so" "${out_dir}/${cluster}/${program}.so"
    flags=$(od -An -tu4 -j48 -N4 "${out_dir}/${cluster}/${program}.so" | tr -d ' ')
    [ "$flags" = 3 ] || { echo "${program} (${cluster}): built sBPF e_flags ${flags}, want 3 (v3)" >&2; exit 1; }
    machine=$(od -An -tu2 -j18 -N2 "${out_dir}/${cluster}/${program}.so" | tr -d ' ')
    [ "$machine" = 247 ] || { echo "${program} (${cluster}): built e_machine ${machine}, want 247 (EM_BPF)" >&2; exit 1; }
  done
done
