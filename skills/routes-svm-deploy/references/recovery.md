# Deployment recovery and inherited v3.1 receipt

Read after `SKILL.md` when a run fails, pauses or appears inconsistent. Inspection commands below read remote state or download records. The explicitly marked remote-submit example is a write and needs task-specific authorization; this reference grants none.

## Reconcile before retry

1. Identify the exact run/attempt, workflow ref, release/deploy-tag SHAs, cluster, selection and approved plan hash. Download its redacted `deploy-v<version>-<cluster>` artifact and inspect each completed/failed step. Record absent artifacts rather than assuming cleanup succeeded.
2. Inspect chain state at confirmed slots: executable bytes/hash, programdata authority and deployment slot, transaction status, config contents, canonical IDL, verification record and remote job. An RPC timeout can follow a committed transaction. Check signatures and accounts before resending; never infer rollback from a failed client or red GitHub check.
3. Separate what landed from what remains. `deploy` can succeed before apply/IDL/verify fails. Apply can finish only some sequential transactions. Configs already equal are skipped; conflicting immutable config is not a retryable missing config. The deployer already waits about ten seconds for a node that is behind (`-32016`, `-32005`) and sends the same signed transaction again when preflight rejected it for an unknown blockhash; any other send error is final, because the transaction may have landed.
4. If the complete retry write set remains authorized, fix the cause, dispatch again and review a **new** plan. Deploy is not step-selective resume: every `Partial` program gets verification again, including verification-record upload and mainnet remote submission, even when only IDL/setup work was missing. Obtain authorization for those repeated writes too. A failed attempt changes chain facts and invalidates the old hash. Do not reuse an old approval, edit the plan/hash, broaden selection or use direct CLI writes to dodge gates.
5. Report independent outcomes: chain deploy/init/readback, canonical IDL, local reproducible hash, uploaded verification record, remote verification status, workflow status and cleanup. Do not collapse them into one green/red result.

### Failed planning or program upload

If planning fails, inspect `failed-plan-v<version>-<cluster>` for the redacted error and any plan already written. Correct missing inputs or a funding shortfall before requesting a new plan; neither failure should reach approval.

The deploy script retries the exact Agave 4.1.1 fee-estimation error `Error: Custom: Invalid blockhash` once, before any transaction was sent. A final loader preflight error (`-32002`) is not retried. Read the RPC simulation logs in `deploy.log` if the provider supplied them, then reconcile the program and recorded buffer before deciding what to retry. A generic preflight error does not establish a funding, bytecode, or blockhash cause.

The Deploy workflow runs the script from `deploy/v<version>`. These script changes do not change an already published tag.

## IDL interruption

Keep exact release IDL bytes and selected plan. `deployer idl` reads the canonical Program Metadata account and scratch buffer before every transaction, writes differing chunks sequentially, then initializes or atomically replaces the whole canonical IDL. A failed upload can resume through a newly reviewed deploy run while authority remains. Do not close a differing canonical IDL or switch to parallel Anchor/metadata upload tooling. Finalization before IDL completion makes recovery impossible through that authority.

## Verification 502 or timeout

In `solana-verify` 0.5.2, `verify-from-repo` builds/checks bytecode and uploads verification parameters to the PDA; it does **not** submit a remote job (`--remote` is rejected as deprecated). The repository script subsequently calls `remote submit-job` on mainnet. That command prints `Verification request sent with request id` after acceptance and then polls. A polling HTTP 502 after that receipt means the job was accepted, not that submission failed. Do not repeat either write command blindly.

Remote verification requires a job receipt and both hashes matching the release executable, even if the CLI exits zero. If submission prints a job ID but polling does not report a final result, the script looks up that job (up to four times, with a 15-second limit per lookup). Recovery requires `Completed` and matching hashes. A 409 without a receipt is not proof of verification. If the step cannot confirm the result, use the read-only checks below; it does not submit again.

Extract the job ID and verification-parameter upload signature from existing logs. Check the job and program with the actual 0.5.2 subcommands:

```bash
# READ: JOB_ID and PROGRAM_ID identify the affected mainnet receipt.
solana-verify remote get-job --job-id "$JOB_ID"
solana-verify remote get-status --program-id "$PROGRAM_ID"
```

These two commands query the OtterSec API only in 0.5.2; they do not use RPC, so supply no credential URL. Do not confuse `get-status` with `get-job`: the latter requires `--job-id`, not a program address. If the service is unavailable, retain the job ID and mark remote status unknown; use later read-only checks, not a new submission as a probe.

If the POST itself returns 502/timeout **without a job ID**, acceptance is unknown. Start with `remote get-status --program-id "$PROGRAM_ID"`, reconcile the uploader's PDA and existing run/service receipts, and obtain service/operator evidence if those reads cannot distinguish pending work from no accepted job. Absence of a job ID or a stale status is not proof of no submission. Leave the outcome unknown and stop rather than probing with another POST.

Read the uploaded verification PDA and actual deployed executable hash without signing or uploading:

```bash
# READ: DEPLOYER is the receipt's public uploader key; RPC_URL is the correct cluster endpoint.
(
  set -euo pipefail
  set +x
  solana-verify get-program-pda --program-id "$PROGRAM_ID" --signer "$DEPLOYER" \
    -u "$RPC_URL" 2>&1 | scripts/deploy-step.sh redact
  solana-verify get-program-hash -u "$RPC_URL" "$PROGRAM_ID" \
    2>&1 | scripts/deploy-step.sh redact
)
```

Compare `On-chain Hash` with `Executable Hash` in remote output (`on_chain_hash` and `executable_hash` in the response), and compare both with `solana-verify get-program-hash` and `get-executable-hash` of the exact released `.so`. Check program, signer/uploader, repository commit, features and image against the intended receipt; a verified status for older bytes is insufficient. Exit 0 alone is insufficient: `verify-from-repo` can return success on a mismatch without uploading a record, so require `Program hash matches`.

If the PDA already matches the intended release and reads establish that **no job was accepted**, a separately authorized minimal recovery can submit only the remote job, without redeploying, re-uploading IDL or rewriting the verification record:

```bash
# WRITE: mainnet remote submission only, after reconciliation and explicit authorization.
(
  set -euo pipefail
  set +x
  solana-verify remote submit-job -u "$RPC_URL" \
    --program-id "$PROGRAM_ID" --uploader "$DEPLOYER" \
    2>&1 | scripts/deploy-step.sh redact
)
```

This is not permission to bypass workflow approval for other writes. A 409/exit-0 response means conflict/no new submission, not success of a newly created job; reconcile with read-only job/status evidence. For accepted jobs, inspect the existing job instead. The repository verification loop stops on the first failure, so later selected programs may never have reached verification: reconcile each program separately.

A full Deploy re-dispatch remains possible only when its complete repeated write set is authorized; prefer the smallest supported recovery matching the proven missing work. Completed deploy/IDL/verification/cleanup needs a truthful incident record, not repeated writes to repair CI color.

## Buffers, keys and records

Per-run explicit buffers apply only when a real policy file exists or the plan selects fewer programs than the full manifest. Before upload, `out/buffers.txt` records program and fresh buffer public address; cleanup closes those buffers and consumed buffers are absent. An RPC error is not proof of absence.

With no policy and selected count equal to manifest count, the existing legacy branch instead closes **all** payer-owned buffers before deployment and during cleanup, even for a full comma-separated selection. Require explicit payer-wide cleanup authority and no unrelated concurrent upload; otherwise stop. Do not manufacture a policy to bypass this branch. If selected cleanup fails, preserve its exact public buffer records and inspect existence/authority before proposing any separately authorized rent recovery.

Delete temporary program, buffer and payer key files even when cleanup fails; public buffer addresses allow later authority-based cleanup without retaining their private keys. Never upload private keys, derivation secrets, RPC URLs or raw secret-bearing logs. Keep redacted plan, logs, public addresses, signatures, slots and asset hashes. Record unresolved rent separately from deleted local keys. Do not remove another operator's files or persistent custody key.

## Upgrade, rollback and drain limits

Inspect `packages/deployer/src/cli.rs`, `classify.rs`, planning code and `scripts/deploy-step.sh` at the **target deploy tag** before making capability claims. Baseline d22d794 has no general upgrade command. Changed bytecode at an existing address classifies as `Foreign`; deploy actions target `New`, not arbitrary in-place replacement. Retained upgrade authority means loader capability, not a supported automatic upgrade workflow.

Normal release changes derive new IDs and therefore new PDA namespaces; they do not migrate old accounts or drain old intents. A rollback is not `git revert` plus rerun: clients/solvers/provers must still service outstanding intents under old addresses. Obtain an explicit settlement/drain and routing plan before abandoning them. Closure cannot retrieve arbitrary escrow tokens/PDA rent, and final programs cannot be closed or upgraded.

The README documents a narrow historical exception: a temporary upgrade corrected an upgradeable LayerZero path, then restored **exact** release bytecode. It was outside plan/hash/approval flow. Do not generalize it or automate it; it needs explicit expert authorization, compatibility review, exact-byte restoration and readback. Finalized LayerZero needs a new program/aggregator rather than that exception. A pre-funded or burned address generally requires a reviewed salt increase and new release, including affected dependents; do not send lamports to a fresh program/programdata address as funding.

## v3.1.0: inherited operational evidence, not a fresh check

Use this receipt only for comparison. Re-read live state before new operations. None of the following is a test performed by this skill's installation.

| Item | Inherited receipt |
|---|---|
| Release | [`v3.1.0`, d22d794c2ced17ba790bdad8a04f3fba7d943086](https://github.com/eco/eco-routes-svm/commit/d22d794c2ced17ba790bdad8a04f3fba7d943086) |
| Deploy source | [`deploy/v3.1.0`, c2946ab2749a4ecb82ecdd857b78ac8de9715fdc](https://github.com/eco/eco-routes-svm/commit/c2946ab2749a4ecb82ecdd857b78ac8de9715fdc), direct child with only ten `declare_id!` substitutions |
| Selection/cluster | `intent_chainer`, mainnet |
| Program | `EcoSEcjWKSEG5NqLW3mpzhC3kP4xWNkUEaywJihB5E84` |
| Existing Portal | `EcoN71qfZMZtxwqW1Ps1kzbNKyfpCEd1izZhh58PqsDb`; chainer uses committed `Order.portal`, not a hardcoded Portal ID |
| Deployment workflow | [run 40784725791](https://github.com/eco/eco-routes-svm/actions/runs/40784725791) concluded **failure**: plan passed; deploy failed at Verify after a remote polling 502. Deployment, IDL and cleanup had succeeded; remote verification later completed. |
| Plan hash | `8705991150fa42dd87544fb753b1d9cec170e6ae8ac518b373ddfb5242558f70` |
| Deployment slot | `462660101` |
| Retained authority | `Cx92mzUNNr7mazZmuB5uTZtaYPNDFs6RwKVYF2hC7kH3` |
| Finality instruction | **NOT FINALIZED**; wait for test-team approval and separate user authorization |
| Completed steps | Deployment, apply, IDL and selected key derivation passed; key/artifact cleanup passed |
| Rebuilt/on-chain hash | `3de806b654e052b482cd41bfe3c456ac48d1d9da785aecf0e10dbf8d3e969ffb` matched |
| Verification parameter upload | `3fFzXpJadS11kpEuZV8hFynXf9f2Xwmc6cxkmuj4aoe9YzmqW96gWPiyAGTnmWxKmj9WqUNaRBhQkMnK2Jdo5DGp` |
| Remote job | [acfb21e7-f688-40c6-b2d7-def82d91e361](https://verify.osec.io/job/acfb21e7-f688-40c6-b2d7-def82d91e361) |
| CI versus remote | Polling HTTP 502 made GitHub red; remote job later reported `Completed` + `Verified` at `2026-10-28T23:28:24.040638` |
| Balance observation | `4.866673050 → 2.872844910 SOL`, delta `1.993828140 SOL`; not transaction-reconciled, not a universal fee |

The release was manually assembled as a **mixed** 24-asset release, versus the old 19 assets: nine old mainnet binaries unchanged; nine inherited IDLs changed only `metadata.version` to `3.1.0`; nine old manifest entries unchanged plus chainer; four new chainer files across both clusters; policy blocked all nine inherited programs. Do not deploy `all`, derive inherited keys under a rotated secret, or write inherited on-chain IDLs. Mainnet inherited assets do not establish a complete old devnet deployment set.

Historical [`v3.0.0`, f2d06e6a81e28bd1d5e0d8cf8fb4b7d542e42376](https://github.com/eco/eco-routes-svm/commit/f2d06e6a81e28bd1d5e0d8cf8fb4b7d542e42376) is an ID-bearing child of main commit `cdf96e8`, not a main commit or ancestor of current main. Its historical `deploy/v3.0.0` points at `4fba2d`, an ID-bearing child of off-main `a64f65e` with the same nine program IDs, but a different source parent. Neither tag is a placeholder-ID main source. Never blindly use the deploy tag as reproducible provenance: resolve the published artifacts against the actual ID-bearing tree/receipts; see `eco-routes-svm-release` for mixed carry-forward checks.

Pinned source anchors: [steps/verification/cleanup](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/scripts/deploy-step.sh), [IDL state machine](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/packages/deployer/src/idl.rs), [lifecycle selection](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/packages/deployer/src/selection.rs), [upgrade exception](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/README.md#administration-and-finalization), [closure limits](https://github.com/eco/eco-routes-svm/blob/d22d794c2ced17ba790bdad8a04f3fba7d943086/README.md#closing), [solana-verify 0.5.2 dispatch](https://github.com/Ellipsis-Labs/solana-verifiable-build/blob/f8cfe2f834f4334aad9c60a29284de0ba396f829/src/main.rs#L490-L502), [remote API implementation](https://github.com/Ellipsis-Labs/solana-verifiable-build/blob/f8cfe2f834f4334aad9c60a29284de0ba396f829/src/api/client.rs#L125-L287).
