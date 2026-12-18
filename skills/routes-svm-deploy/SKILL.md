---
name: eco-routes-svm-deploy
description: Plan, deploy, inspect or recover Eco Routes SVM releases, selected-program deployments, IDL uploads and verification failures. Use for mainnet/devnet deployment readiness, funding, 502 verification recovery, and separately authorized finalize/close decisions; never treat skill invocation as permission to write.
---

# Eco Routes SVM deployment

Operate in `eco/eco-routes-svm`. Read its `CLAUDE.md` and `SECURITY.md`. Keep vulnerabilities and security fixes private under that policy. This skill changes no program or pipeline behavior.

## Authorization and scope

Default to read-only planning. A workflow dispatch is a write, even though its first job only reads chain state. Do not dispatch, fund, derive secret keys, deploy, initialize, upload an IDL/verification record, submit a remote verification job, finalize, close or upgrade without user authorization covering those exact actions, cluster, release and programs. A request to inspect or invoke this skill grants none of those permissions. Do not ask again for actions already explicitly authorized; stop when the requested scope ends.

Deployment approval is not finalization approval. Never finalize automatically. Keep upgrade authority until the test team approves and the user separately authorizes finalization. Never approve your own GitHub environment job or bypass required reviewers/self-review protection.

For release creation or artifact construction, use installed `eco-routes-svm-release` (repository source: `skills/routes-svm-release/SKILL.md`).

## Choose the path

**Default: plan the requested programs from an existing release, then use the existing Deploy workflow only when authorized.** Sections 1–4 apply to ordinary full or subset deployments; selection is not specific to one program or a mixed release.

| Situation | Path |
|---|---|
| First deployment of an ordinary release, or an authorized subset | Use the full manifest, explicit program selection, required configuration inputs and current plan; retain the buffer-scope gate below. |
| Policy-bearing release | Apply the published policy; selected programs may write, while unselected dependencies remain read-only. Never infer the permitted set from a past release. |
| Interrupted run, IDL failure, verification error or uncertain transaction | Read [recovery.md](references/recovery.md), reconcile each completed/remaining operation, then choose the smallest supported authorized recovery. Do not default to a full re-dispatch. |
| Unsupported state or compatibility mismatch | Gather current source/asset/chain evidence, report the exact blocker and propose a scoped plan. Continue read-only preparation; do not broaden selection, change identities or invent an upgrade/rollback route. |

Historical receipts in the recovery reference are examples, not current addresses, costs, completion status or authority evidence.

## 1. Establish immutable identity

Record repository, version (without `v`), cluster, exact comma-separated lib names, release commit, deploy-tag commit, workflow ref and asset hashes. Resolve `v<version>` and `deploy/v<version>` independently; the latter supplies real `declare_id!` values and the deployer/scripts used by execution. Do not assume an arbitrary old deploy tag belongs to its release. Use a clean checkout of that deploy tag for local planning; do not replace a teammate's checkout.

Download the complete release manifest and target-cluster assets into a fresh directory. Keep any `deployment-policy.json` beside `program-ids.json`; verify the release's asset list first, because absence of policy means legacy deployability, not a download failure to ignore.

```bash
# Read/download only. VERSION and CLUSTER are the reviewed values.
gh release download "v${VERSION}" --repo eco/eco-routes-svm --dir release \
  --pattern program-ids.json --pattern deployment-policy.json \
  --pattern "*.${CLUSTER}.so" --pattern "*.${CLUSTER}.json"
```

Check selected `.so` filenames, IDL `.address`, manifest address and deploy-tag `declare_id!` agree (`scripts/deploy-step.sh check` performs those checks with `ASSETS`, `CLUSTER`, `PROGRAMS`). Hash the downloaded bytes and retain the release asset inventory. Do not rebuild or substitute local `anchor build` output. Verification must use the release's digest-pinned `VERIFY_IMAGE` and mainnet feature where applicable.

Use comma-separated lib names from the manifest, not hyphenated directory names. Reject unknown, empty, duplicate or policy-forbidden names. Select exactly the authorized set; `all` is supported for ordinary mainnet releases but includes the full-manifest buffer-cleanup scope described below, and mixed policy can reject it. **On devnet `all` always fails** (it includes the provers that need EVM/Tron peers); see [Cluster rules](#cluster-rules-evmtron-peers). Keep the **full** manifest for transitive dependency validation, but derive keys and write only selected programs. Unselected dependencies must already have matching deployed bytecode; they receive no deploy/init/reserve/IDL/verify writes.

## 2. Review environment and keys without exposing them

| Location | Required identity/control |
|---|---|
| GitHub `release` environment | Required reviewers, self-review prevented, allowed deployment refs reviewed (`main`, or explicitly protected release branches) |
| Environment `DEPLOYER_KEYPAIR` | JSON payer and upgrade-authority keypair; derive **public key only** in a trusted secret-handling context |
| Repository `DEPLOYER_ADDRESS` | Must equal that public key and every selected partial program's expected authority |
| Environment `PROGRAM_KEYPAIR_SECRET` | Same derivation secret that produced selected release addresses; deploy only, never needed by read-only planning/finalize/close |
| Repository `ALCHEMY_API_KEY` | Solana mainnet/devnet RPC access; URL contains credential and must stay redacted |
| Tag rules/review | Protect `v*` and `deploy/*`; review workflow, derivation-script and salt changes |

Secret names/listing do not prove their values match. Ask an authorized holder to attest the pubkey/derivation identity if inaccessible; do not export secrets to chat or artifacts. A trusted holder can run `solana-keygen pubkey "$KEYPAIR"` locally. The workflow's second plan uses that pubkey and rejects mismatch with the first plan hash. Do not disable the gate to fix a mismatch. Derivation independently rejects selected keys whose addresses do not match the manifest.

Check the active operator and repository access read-only before planning a workflow:

```bash
gh auth status --no-refresh
gh api user --jq .login
gh repo view eco/eco-routes-svm --json nameWithOwner,viewerPermission,defaultBranchRef
gh api repos/eco/eco-routes-svm/environments/release \
  --jq '{name,protection_rules,deployment_branch_policy}'
```

Do not print tokens (`gh auth token`, token-bearing config dumps or debug traces). Compare this identity with the authorized operator and actual environment reviewer/branch policy; repository `ADMIN` is not permission for every action or self-approval. If environment policy is inaccessible or custom deployment branch restrictions are present, obtain the authorized administrator's read-only policy evidence before dispatch; do not treat missing evidence as no protection.
Inspect `gh ruleset list --repo eco/eco-routes-svm` and `gh api repos/eco/eco-routes-svm/environments/release/deployment-branch-policies` for rules and custom allowed refs; unreadable policy remains an explicit blocker to dispatch, not to local preparation.
Read the public planner identity with `gh variable get DEPLOYER_ADDRESS --repo eco/eco-routes-svm` and check for a `release` environment override using `gh variable list --repo eco/eco-routes-svm --env release`. This reveals no secret values. Confirm it matches the authorized payer public key; do not infer that secret metadata proves wallet ownership.

## 3. Produce a plan without dispatch

Use the deploy-tag-built `deployer` (separate Cargo workspace/lockfile). Obtain toolchain versions and build procedure from that tag's `.github/actions/setup-deployer/action.yaml`; do not silently use a binary built from main. Run `deployer plan --help` before use. `plan` reads RPC and writes local plan/log files, not chain state; it needs no payer or program private keys.

Use a fresh evidence directory for each plan: summaries append, so reusing an old summary can mix stale balances with current results. Preserve prior receipts rather than presenting the first summary block as the latest plan.
Before handoff or temporary-directory cleanup, copy the redacted receipts to the operator's chosen durable evidence store. Report that retained location; a temporary path alone is not durable retention.

```bash
# In the reviewed deploy-tag checkout. Set RPC_URL privately; never enable shell tracing.
# DEPLOYER is the reviewed public key; PROGRAMS is the exact selection; CLUSTER is devnet or mainnet.
# Mainnet: export EVM_VERSION (the deployer reads it) and download that release into EVM_DIR first
# (rule 3 below); export LAYERZERO_PATHS only when PROGRAMS includes layerzero_prover.
# Devnet: leave EVM_VERSION and LAYERZERO_PATHS unset; PROGRAMS is an explicit peerless list.
(
  set -euo pipefail
  set +x
  export ASSETS=release
  evm=()
  [ "$CLUSTER" = devnet ] || evm=(--evm-assets "$EVM_DIR")
  receipt_dir=$(mktemp -d "${TMPDIR:-/tmp}/routes-svm-plan.XXXXXXXX")
  printf 'Plan receipt directory: %s\n' "$receipt_dir"
  deployer plan --version "$VERSION" --cluster "$CLUSTER" \
    --program-ids "$ASSETS/program-ids.json" --assets "$ASSETS" \
    --out "$receipt_dir/plan.json" --summary "$receipt_dir/summary.md" \
    --programs "$PROGRAMS" --deployer "$DEPLOYER" ${evm[@]+"${evm[@]}"} \
    2>&1 | scripts/deploy-step.sh redact | tee "$receipt_dir/plan.log"
)
```

Programs without config initialization need no unrelated configuration inputs. For selected programs that require them, supply reviewed inputs through CLI flags or environment: `POLYMER_EMITTERS`, `LAYERZERO_PATHS`, `HYPER_RESERVE_LAMPORTS`, `LAYERZERO_RESERVE_LAMPORTS`, `COMPUTE_UNIT_PRICE`, and on mainnet `EVM_VERSION` plus `--evm-assets "$EVM_DIR"`. Read the tag's README deployment input table and `packages/deployer/src/inputs.rs` for exact JSON; never use example peer/worker addresses as real configuration. Aggregator membership comes from the release, not an operator override.

### Cluster rules: EVM/Tron peers

Hyperlane senders, LayerZero peers and CCTP peers are never operator inputs. They come only from the published `eco/eco-routes` (EVM/Tron) release that pins this SVM release. The four programs that need them are `hyper_prover`, `layerzero_prover`, `cctp_prover` and `aggregator_prover` (the aggregator's members are those provers). The rules below are enforced by both `deploy.yml` and the deployer; follow them, do not work around them.

1. **Devnet: select an explicit peerless list.** Devnet has no EVM release, so any selection containing one of the four programs fails with `DevnetPeers` before the chain is read. `programs=all` always contains them, so on devnet it always fails. Pass the explicit list instead, limited to the authorized set: `portal`, `intent_chainer`, `local_prover`, `flash_fulfiller`, `proof_helper`, `polymer_prover` (e.g. `programs=portal,intent_chainer,local_prover,flash_fulfiller,proof_helper,polymer_prover`). Dependencies you do not select must already be live with matching bytecode; read them from the release with `jq 'map_values(.dependencies)' "$ASSETS/program-ids.json"`. Never switch the cluster, pass a stand-in EVM release, or patch the deployer to get a peered prover onto devnet. If a task requires one there, stop and report it as out of scope.
2. **Devnet: never set `evm_version`, `--evm-assets` or `layerzero_paths`.** An EVM release pins mainnet SVM program IDs and mainnet EVM/Tron prover addresses, so it has no meaning on devnet. Leave them empty or omitted. `polymer_emitters` is still a devnet input (the EVM testnet `PolymerProver` addresses).
3. **Mainnet: `evm_version` is required on every plan**, including chainer-only plans. Find the EVM release that pins this SVM version; never guess or pick the latest:

   ```bash
   # READ: prints the SVM version and program-ids hash an EVM release pins.
   gh release download "v$EVM_VERSION" --repo eco/eco-routes --pattern release-manifest.json -O - \
     | jq '{version, svm: .svm.version, programIdsSha256: .svm.programIdsSha256}'
   sha256sum "$ASSETS/program-ids.json"
   ```

   `svm` must equal `$VERSION` and `programIdsSha256` must equal the hash of this release's `program-ids.json`. For a local plan, download the two assets into `EVM_DIR` and pass `--evm-assets "$EVM_DIR"`, as the workflow does: `gh release download "v$EVM_VERSION" --repo eco/eco-routes --dir "$EVM_DIR" --pattern release-manifest.json --pattern SHA256SUMS`. Before the chain is read, the plan checks:
   - `release-manifest.json` appears exactly once in `SHA256SUMS` with its hash
   - `manifest.version` equals `evm_version`
   - `svm.repository` is `eco/eco-routes-svm`, `svm.version` is `$VERSION`, and `svm.programIdsSha256` matches the local `program-ids.json`
   - each `svm.readiness` row names its prover's config PDA

   It then decodes the peers from those rows, rejecting a readiness name or LayerZero EID listed twice. The plan summary prints `EVM/Tron peers from eco/eco-routes v<evm_version> (release-manifest.json sha256 …)`, and the plan hash covers that version and hash. When selecting `layerzero_prover`, `layerzero_paths` must name exactly the LayerZero EIDs of that release; without `layerzero_prover` selected it must be empty.

   Release trust (known limit, accepted for now): `SHA256SUMS` checks the manifest's integrity, not who published it. Authenticity rests on who can edit `eco/eco-routes` releases, and a prerelease with a numeric tag is accepted too. Check that the release is a non-draft, non-prerelease (`gh release view "v$EVM_VERSION" --repo eco/eco-routes --json isDraft,isPrerelease`). Immutable releases are the planned fix.
4. **Errors and the correct response.** The deployer prints the message; the variant is in `packages/deployer/src/commands.rs` (`commands::Error`) or `packages/deployer/src/evm_release.rs` (`evm_release::Error`, wrapped as `commands::Error::EvmRelease`). None of these errors is ever fixed by weakening the check.

| Variant | Message starts with | Cause | Response |
|---|---|---|---|
| `commands::Error::DevnetPeers { programs }` | `devnet cannot deploy <programs>` | Devnet selection includes a peered prover, e.g. `all` | Re-plan with the explicit peerless list from rule 1, without the named programs |
| `commands::Error::MainnetOnlyInput { input }` | `<input> is mainnet-only` (workflow: `evm_version and layerzero_paths are mainnet-only`) | `evm_version`, `evm_assets` or `layerzero_paths` set on devnet | Clear that input and re-plan |
| `commands::Error::MissingEvmRelease` | `a mainnet deploy needs evm_version` (workflow: `mainnet needs evm_version`) | Mainnet plan without `evm_version` or `--evm-assets` | Find the pinning release with rule 3 and re-plan; if none pins `$VERSION`, stop and report |
| `evm_release::Error::SvmVersion` | `EVM release v<x> pins SVM v<y>, not v<z>` | Pin mismatch: that EVM release belongs to another SVM release | Use the EVM release that pins `$VERSION`. If none exists, stop: the fix is deploying SVM `v<y>` or cutting an EVM release that pins `v<z>`, both human decisions |
| `evm_release::Error::ProgramIds` | `EVM release v<x> pins program-ids.json sha256 …, but program-ids.json hashes to …` | This SVM release's program IDs are not the ones the EVM release was built against | Stop and report; do not re-derive IDs or edit `program-ids.json` |
| `evm_release::Error::NoSvmPin`, `evm_release::Error::Repository` | `EVM release v<x> pins no SVM release`, `… pins SVM peers from …, not eco/eco-routes-svm` | That EVM release does not pin an SVM release of this repository | Choose the EVM release that pins `$VERSION` (rule 3); if none, stop and report |
| `evm_release::Error::Read`, `evm_release::Error::Json` | `cannot read EVM release file …`, `EVM release file … is not valid` | Assets not downloaded into `EVM_DIR`, wrong directory, or a truncated file | Download the two assets into a fresh `EVM_DIR` (rule 3) and re-plan |
| `evm_release::Error::Checksum`, `evm_release::Error::Version` | `EVM release file … is missing from SHA256SUMS, listed more than once, or does not match it`, `the EVM release manifest is for v…, not v…` | Corrupt, partial, duplicated or mismatched download | Re-download into a fresh `EVM_DIR` once; if it repeats, stop and report a possibly altered release |
| `evm_release::Error::ConfigAccount`, `evm_release::Error::Row`, `evm_release::Error::UnknownProgram` | `… lists <prover> peers for account …, not its config …`, `… lists a … peer row … that is not …`, `… lists peers for …, which this SVM release does not have` | The EVM release's readiness rows do not fit this SVM release | Stop and report; the EVM release must be fixed upstream |
| `evm_release::Error::NoPeers` | `EVM release v<x> lists no peers for <program>` | The selected prover has no peers in that release | Drop it from the selection if authorized; otherwise stop and report |
| `evm_release::Error::PathEids` | `layerzero_paths must name exactly the EIDs of EVM release v<x>: missing […], unexpected […]` | Paths JSON does not match the release's LayerZero peers | Add a reviewed path for each missing EID, remove each unexpected one, re-plan |
| `evm_release::Error::DuplicateReadiness`, `evm_release::Error::DuplicateEid` | `EVM release v<x> lists the readiness of … more than once`, `… lists LayerZero EID … more than once` | Malformed manifest; the EVM release producer cannot emit this | Stop and report; the EVM release must be fixed upstream |
| `evm_release::Error::InvalidPaths` | `invalid layerzero_paths JSON` | `layerzero_paths` is not a JSON object keyed by EID | Fix the JSON shape (`{"<eid>": {send_uln, receive_uln, executor}}`) and re-plan |
| `inputs::Error::InvalidLayerZeroJson` | `invalid layerzero JSON: …` | The shape and EIDs are right, but a path's contents are not (unknown or missing field, bad DVN or executor address, wrong number type) | Fix that path's `send_uln` / `receive_uln` / `executor` fields as the message names, and re-plan |
| `evm_release::Error::UnselectedPaths` | `layerzero_paths is set but layerzero_prover is not selected` | Paths given for a plan that writes no LayerZero config | Clear `layerzero_paths` and re-plan; never add `layerzero_prover` just to consume them |

Review normalized inputs, selected set, policy, dependency closure, genesis hash, deployer, observed bytecode/authority/configs, actions, funding and `plan_hash`:

| Status | Meaning/action |
|---|---|
| `New` | Absent program and programdata; eligible for new deployment |
| `Partial` | Release bytes match; authority is deployer. Plan always includes verification; init/IDL skip equal state |
| `Live` | Matching immutable program; leave unchanged |
| `Closed` | Missing programdata; burned address; cannot redeploy |
| `Foreign` | Wrong bytes/authority/account type, or pre-funded new address/programdata; stop |

A status is not a health verdict. In particular `Partial` may be fully deployed but intentionally not finalized. Re-dispatching Deploy is not step-selective recovery: it repeats verification-record writes and, on mainnet, remote job submission even if verification already succeeded. Authorize those repeated writes explicitly before proposing a retry. The hash binds selection, policy, release/binaries, genesis, public key, inputs/price and read facts; balances are excluded. Keep the local plan as readiness evidence, not permission or a hash to force onto a later workflow.

### Funding is not a flat fee

Use the current plan estimate, not historical SOL spent. It includes program rent, reserve shortfalls, IDL rent/scratch peak, signature/priority fees and an allowance for config/unpriced transactions. Loader-v3 drains upload buffers back before charging larger programdata; do not double-count buffer rent as permanently spent. Rent remains locked while accounts remain; final program rent cannot be reclaimed. IDL replacement scratch rent is returned. Reserve deposits are protocol balances, not transaction fees.

`compute_unit_price` is micro-lamports/CU, bound to the plan; apply uses price × 1.4M CU per v1 transaction. A LayerZero reserve must cover pending endpoint/ULN setup and remain rent-exempt; operational proof rent also needs ongoing funding. A shortfall fails after plan evidence is written. Funding is a separate authorized transfer; afterwards re-plan. Do not infer that a failed run sent nothing or that its balance delta equals network fees.

## 4. Execute only the authorized workflow scope

Read current `deploy.yml` and the release-tag script before dispatch. The dispatch ref and the deploy tag are different identities. `deploy.yml` (its input validation, including the devnet refusal) runs from the ref you dispatch. The deployer and `deploy-step.sh` come from `deploy/v${VERSION}`, which the workflow checks out. **Dispatch from `main`.** The `release` environment also allows `releases/*`, but a maintenance branch can carry an older `deploy.yml`. Never dispatch from a feature branch, a PR head or a tag. Deploy tags cut before the EVM-release deployer (`v3.4.0` and earlier) cannot plan mainnet: their deployer rejects `--evm-assets`. That needs a newer SVM release, not a workaround. Confirm no same-cluster lifecycle run overlaps. One concurrency group covers Deploy/Finalize/Close; newer waiting runs can cancel older waiting runs.
A dispatch used only to inspect the plan must be rejected/cancelled at its pending environment gate by an authorized operator. Leaving it waiting retains the shared cluster concurrency slot and can block other lifecycle runs. Prefer local read-only planning when no execution is authorized.

Only when dispatch is authorized, dispatch Deploy with `--ref main` and the reviewed version, cluster and exact `PROGRAMS` selection. Add any required program-specific workflow inputs from the reviewed configuration (`polymer_emitters`, reserves); do not dispatch with missing setup inputs. Use the block for the cluster:

```bash
# WRITE: creates a deployment workflow run; requires explicit scope authorization.
# Devnet: PROGRAMS is an explicit peerless list; never pass evm_version or layerzero_paths.
gh workflow run deploy.yml --repo eco/eco-routes-svm --ref main \
  -f version="$VERSION" -f cluster=devnet -f programs="$PROGRAMS" \
  -f compute_unit_price="$COMPUTE_UNIT_PRICE"
```

```bash
# WRITE: creates a deployment workflow run; requires explicit scope authorization.
# Mainnet: evm_version always; layerzero_paths only when PROGRAMS includes layerzero_prover
# (leave LAYERZERO_PATHS unset or empty otherwise).
lz=()
[ -z "${LAYERZERO_PATHS:-}" ] || lz=(-f "layerzero_paths=$LAYERZERO_PATHS")
gh workflow run deploy.yml --repo eco/eco-routes-svm --ref main \
  -f version="$VERSION" -f cluster=mainnet -f programs="$PROGRAMS" \
  -f compute_unit_price="$COMPUTE_UNIT_PRICE" -f evm_version="$EVM_VERSION" \
  ${lz[@]+"${lz[@]}"}
```

For other selections include their reviewed workflow inputs. Stop at the environment gate for independent human review. Read the actual plan-job summary, not only the local readiness plan. The approved job re-plans with the secret's public key and requires the same hash; apply rechecks before writes. Changed chain state means a fresh plan/review, never gate bypass.

Execution order:
1. Derive only selected program keys. Before uploading, apply the buffer-scope gate below; deploy selected `New` programs using the script's selected or legacy branch.
2. `deployer apply` funds selected reserve shortfalls, initializes selected configs and reads them back.
3. `deployer idl` writes/read-checks selected upgradeable canonical Program Metadata IDLs, resuming sequential chunk writes. Never substitute `anchor idl init/upgrade` or the parallel metadata CLI.
4. Verify selected program bytes with `solana-verify verify-from-repo --arch v3` (released programs are sBPF v3 since SIMD-0500; `deploy.yml` already ran the dispatch ref's `scripts/sbpf-gate.sh` against the live cluster rule, and `check`/`deploy` refused any non-v3 EM_BPF `.so`, before writing); require `Program hash matches`, not exit code alone. This uploads verification parameters; on mainnet the script then submits the remote job with `remote submit-job`.
5. Run the same branch's buffer cleanup, delete temporary program/buffer/payer keys even on failure, and retain redacted public records. Cleanup scope is not determined by the spelling of `programs`.

**Buffer-scope gate:** `legacy_full_deploy` is true exactly when `deployment-policy.json` is absent **and** the plan's selected count equals the full manifest count. It includes a comma-separated list naming every program, not only `all`. That branch runs payer-wide `solana program close --buffers` before deployment and again during cleanup, and does not use per-run explicit buffers. Before dispatch/approval, require explicit authority over every payer-owned buffer and evidence that no unrelated/concurrent upload uses that payer, including outside this repo's concurrency group. Otherwise stop; narrowing selection is only acceptable if it still matches the authorized deployment, not as a policy bypass. With a genuine mixed-release policy, or a proper subset, the existing selected branch uses fresh per-run buffers and closes only those recorded addresses. Do not add a synthetic policy solely to force a different branch.

Config init applies to hyper/polymer/CCTP/aggregator/LayerZero only. Portal, chainer, local prover, flash fulfiller and proof helper have no config init. Init, IDL and verification-record writes require upgrade authority and precede any finalization. Success ends **NOT FINALIZED**, with authority recorded.

## 5. Recovery, lifecycle and handoff

Use [recovery.md](references/recovery.md) for transaction reconciliation, IDL interruption, verification 502s, targeted buffer cleanup, upgrade/rollback limits and the v3.1 receipt. Never rerun writes just to make GitHub green.

Finalize and Close require separate task authorization, explicit selection and independent environment approval. Their read-only readiness commands are `deployer plan-finalize` and `deployer plan-close`, with `--version`, `--cluster`, `--program-ids`, `--assets`, `--out`, `--programs`, `--deployer` and private `RPC_URL`; inspect the deployed tag's CLI first. Policy still blocks inherited programs, including `all` on mixed releases.
Read-only lifecycle readiness checks may proceed during deployment planning without authority to finalize or close. Only execute their workflows after separate authorization; readiness evidence is not permission for a lifecycle write.
If you lack finalization authority or test-team approval, do not dispatch Finalize. You may run `deployer plan-finalize` locally and hand the redacted readiness report to an authorized operator. `DependencyNotFinal` for an upgradeable Portal is a valid stop, not permission to finalize Portal or broaden a mixed-release selection.

Finalize removes upgrade authority irreversibly. Require test-team approval, exact canonical IDLs, deployer-uploaded verification record and initialized configs. Dependencies must already be final or finalize first within the authorized, policy-allowed selection. **Inherited dependencies must already be immutable**: mixed-release policy prevents selecting them for finalization, so stop if one remains upgradeable; never bypass policy to finalize the dependent. LayerZero additionally requires full pinned setup, frozen active complete ALT, and real outbound/inbound tests plus readbacks for **every** mainnet path. Never replace that gate with a generic CI success.

Close burns addresses permanently, refuses final programs and programs required by final dependents, and closes dependents first. Close canonical IDL/scratch accounts **before** program closure; otherwise their authority/rent is stranded. Program closure does not drain arbitrary PDAs, escrow tokens, proof/reserve balances or endpoint/ULN accounts. Reconcile users' live intents and funds before proposing abandonment. Do not portray close as rollback.

Deliver: identity/asset hashes, selection and untouched dependencies, redacted plan/hash, normalized inputs, funding estimate, authorization/reviewer boundaries, run URL, each step's outcome, transaction signatures/slots, authority and finality state, IDL/hash/remote-job evidence, cleanup status, blockers and next authorized action. Label inherited receipts separately from new observations.

## Source baseline

These are pinned instructions, not proof of current chain state. Re-read the target tag when it differs:
- [Deploy workflow](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/.github/workflows/deploy.yml), [setup action](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/.github/actions/setup-deployer/action.yaml).
- [CLI](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/packages/deployer/src/cli.rs), [classification](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/packages/deployer/src/classify.rs), [deployment steps](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/scripts/deploy-step.sh).
- [Operational documentation](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/README.md#deploying-a-release), [security policy](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/SECURITY.md).
