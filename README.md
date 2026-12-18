# Eco Routes SVM

A cross-chain intent protocol built on Solana, enabling users to create intents that are fulfilled by solvers across different blockchain networks. This implementation uses Hyperlane for cross-chain message passing.

## Table of Contents

- [Security](#security)
- [Architecture Overview](#architecture-overview)
- [Setup & Installation](#setup--installation)
- [Development Commands](#development-commands)
- [Programs](#programs)
- [Testing](#testing)
- [Deployment](#deployment)
- [Agent operations skills](#agent-operations-skills)
- [Release](#release)
- [Contributing](#contributing)

## Security

The programs in this repository are **deployed on-chain and custody user funds.** A
vulnerability that becomes public before it is fixed can be exploited immediately and
irreversibly — public disclosure of an unpatched bug is itself the attack.

**If you find a security vulnerability, report it privately. Do not open a public pull
request, push a branch, or open a public issue.** Report it through the
[**Security tab → "Report a vulnerability"**](https://github.com/eco/eco-routes-svm/security),
which opens a private advisory visible only to you and the maintainers. Because it is
often unclear whether affected code is already deployed, treat **any** security fix as
sensitive until a maintainer confirms the code is not deployed.

See [`SECURITY.md`](./SECURITY.md) for the full policy, including specific instructions
for AI coding agents. This applies to humans and automated tools alike.

## Architecture Overview

### Core Components

#### **Portal Program** (`programs/portal/`)
The main intent protocol that manages the complete intent lifecycle:

- **Intent Creation**: Users define cross-chain operations with specific parameters
- **Intent Funding**: Users escrow reward tokens to incentivize solver execution
- **Intent Fulfillment**: Solvers execute the requested operations and provide proof
- **Proof Validation**: Validates fulfillment proofs from destination chains
- **Reward Settlement**: Distributes rewards to successful solvers

#### **Hyper-Prover Program** (`programs/hyper-prover/`)
A specialized program that integrates with Hyperlane for cross-chain message delivery:

- **Cross-Chain Messaging**: Uses Hyperlane to send fulfillment notifications to source chains
- **Message Validation**: Uses Hyperlane's default ISM (Interchain Security Module) for message security — the prover does not configure a custom ISM, so the mailbox's default ISM is used for all incoming messages
- **Account Management**: Manages proof accounts and cleanup operations

#### **Polymer-Prover Program** (`programs/polymer-prover/`)
A pull-based prover backed by Polymer's proof network:

- **Proof Validation**: Permissionless `validate` CPIs Polymer's `validate_event` and reads the freshly-written result account in the same instruction, then mirrors the Solidity `PolymerProver.validate` checks before creating idempotent `Proof` PDAs
- **Reverse Direction**: `prove` emits a `Prove: program: <id>, <hex>` log per intent for the EVM `PolymerProver.validateSolana` side to parse (at most 24 intents per call; see the `prove` note under [Polymer-Prover Program](#polymer-prover-program) for the per-transaction log budget)
- **Proof Cleanup**: Called back by Portal during `withdraw` to close the Proof PDA and reclaim rent

#### **LayerZero-Prover Program** (`programs/layerzero-prover/`)
A LayerZero V2-backed prover, both directions, intended as a liveness member of the 1-of-N aggregator. Outbound is two steps (`prove` then a permissionless `send_message`) and inbound follows LayerZero's executor V2 flow; see [LayerZero-Prover Program](#layerzero-prover-program).

#### **CCTP-Prover Program** (`programs/cctp-prover/`)
A Circle CCTP V2 generic-message prover, both directions; an aggregator member and the preferred prover on fast-attested lanes. Outbound `prove` sends the batch in one step through Circle's `message_transmitter_v2`; inbound is Circle's permissionless `receive_message`, which calls back into the program to create `Proof` PDAs. See [CCTP-Prover Program](#cctp-prover-program).

#### **Local-Prover Program** (`programs/local-prover/`)
A prover for same-chain intents (Solana source and destination):

- **Proof Creation**: Accepts either Portal's or Flash-Fulfiller's prover-scoped prove authority as the authorized caller
- **Proof Cleanup**: Called back by Portal during `withdraw` to close the Proof PDA and reclaim rent

#### **Flash-Fulfiller Program** (`programs/flash-fulfiller/`)
An atomic orchestrator that lets solvers fulfill intents with zero capital — the reward funds the fulfillment in a single transaction:

- **Atomic Flow**: CPIs `local_prover.prove` → `portal.withdraw` → `portal.fulfill` → sweep leftover tokens and SOL to a claimant
- **Flash Vault PDA**: Acts as the transient intermediary; owns ATAs during execution and is drained at the end
- **Optional Intent Buffer**: `set_flash_fulfill_intent` stores a full route + reward under a PDA so callers can later invoke `flash_fulfill` with just the intent hash

#### **Intent-Chainer Program** (`programs/intent-chainer/`)
Publishes an intent whose reward amount is only known once an earlier intent executes. `chain` measures the order-specific escrow ATA, renders the measured amount and any remote vault recipients into the child route, pushes the balance into the child's vault and optionally CPIs `portal::publish`. It has no config `init` and no config account, so a release deploys, verifies and finalizes it (after `portal`, which it depends on through Cargo) without any inputs. See [`programs/intent-chainer/README.md`](programs/intent-chainer/README.md).

### How They Work Together

The optional **Aggregator-Prover** (`programs/aggregator-prover/`) forwards proof validation and cleanup to an immutable set of concrete provers. Solvers deliver a concrete proof and withdraw through the aggregator, with no aggregation transaction or aggregate proof PDA.

```mermaid
sequenceDiagram
    participant User
    participant SourcePortal as Portal (Source Chain)
    participant DestPortal as Portal (Destination Chain)
    participant Solver
    participant DestProver as HyperProver (Destination Chain)
    participant Hyperlane
    participant SourceProver as HyperProver (Source Chain)

    User->>SourcePortal: Publish Intent
    User->>SourcePortal: Fund Intent
    Solver->>DestPortal: Fulfill Intent
    Solver->>DestPortal: Prove Intent
    DestPortal->>DestProver: Send Proof Message
    DestProver->>Hyperlane: Send Proof Message
    Hyperlane->>SourceProver: Deliver Proof Message
    SourceProver->>SourceProver: Handle & Create Proof Account
    Solver->>SourcePortal: Withdraw Rewards
    SourcePortal->>SourceProver: Verify Proof
    SourcePortal->>Solver: Release Rewards
```

1. **Intent Lifecycle**: Portal manages the full intent creation, funding, and fulfillment process
2. **Cross-Chain Messaging**: HyperProver handles Hyperlane message passing for proof delivery
3. **Security**: Hyperlane's **default ISM** validates cross-chain messages — the HyperProver returns `None` for its ISM, deferring to the mailbox's configured default ISM
4. **Cleanup**: Proof accounts are closed after successful validation to reclaim rent

### Key Features

- **Multi-Chain Support**: Works with any Hyperlane-supported blockchain
- **Solver Incentives**: Reward-based system encourages solver participation
- **Gas Optimization**: Efficient account management and rent reclamation
- **Security**: Multi-layered validation through Portal and Hyperlane

## Setup & Installation

### Prerequisites

Install the required toolchain components:

#### 1. Install Rust
```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source ~/.cargo/env
```

#### 2. Install Solana CLI
```bash
sh -c "$(curl -sSfL https://release.anza.xyz/v4.1.1/install)"
export PATH="~/.local/share/solana/install/active_release/bin:$PATH"
```

Use this exact version. CI pins it (`SOLANA_VERSION` in `.github/workflows/`) so the CLI
tooling matches a release build. Note it does **not** decide which rustc compiles the on-chain
programs — anchor-cli 1.x hard-codes `--tools-version v1.52` (rustc 1.89.0-dev) when invoking
`cargo build-sbf`, so the Anchor version is what moves the bytecode compiler. That build is for
tests only: released programs are built `--arch v3` with platform-tools v1.53 (see Releases).

#### 3. Install Anchor CLI
```bash
cargo install --git https://github.com/coral-xyz/anchor avm --force
avm install 1.1.2
avm use 1.1.2
```

#### 4. Install Additional Tools
```bash
# For import sorting
cargo install cargo-sort

# For golden file testing
cargo install goldie

# Set Rust toolchain
rustup toolchain install 1.97.1
rustup default 1.97.1
```

### Project Setup

#### 1. Clone and Setup
```bash
git clone <repository-url>
cd eco-routes-svm
```

#### 2. Configure Solana
```bash
# Set to localnet for development
solana config set --url localhost

# Generate keypair if needed
solana-keygen new
```

#### 3. Build the Project
```bash
anchor build
```

## Development Commands

### Building
```bash
# Build all programs (localnet - includes dummy-ism for testing)
anchor run build-localnet

# Build for devnet (excludes dummy-ism)
anchor run build-devnet

# Build with mainnet feature (REQUIRED for mainnet deployment)
anchor run build-mainnet

# Build specific program
anchor build --program portal
```

### Testing
```bash
# Run all tests (unit + integration)
anchor test

# Run only unit tests
cargo test

# Run integration tests only
cargo test --package integration-tests

# Run specific test file
cargo test --test prove_hyper_prover

# Run with test output
cargo test -- --nocapture
```

### Code Quality (PR Checks)

Run these commands to ensure your PR passes all checks:

```bash
# Format code
cargo +nightly fmt

# Sort imports
cargo sort --workspace

# Run clippy linting (do NOT pass --all-features; portal's cpi feature has broken Anchor codegen)
cargo clippy --all-targets -- -D warnings

# Run all tests
anchor test

# Update golden files (if needed)
GOLDIE_UPDATE=1 cargo test

# The deployer is its own workspace; its tests load target/deploy, so build first
cargo +nightly fmt --all --manifest-path packages/deployer/Cargo.toml
cargo sort packages/deployer
cargo clippy --manifest-path packages/deployer/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path packages/deployer/Cargo.toml
```

### Available Anchor Scripts

```bash
# Build scripts
anchor run build-localnet   # Build for localnet (includes dummy-ism)
anchor run build-devnet     # Build for devnet (excludes dummy-ism)
anchor run build-mainnet    # Build for mainnet with mainnet feature

# Test script
anchor run test             # Run all tests
```

### Development Workflow
```bash
# Start local validator
solana-test-validator

# Build and deploy programs for localnet (includes dummy-ism for testing)
anchor run build-localnet
anchor deploy

# Or use all-in-one test command
anchor test

# Run integration tests against deployed programs
anchor test --skip-deploy
```

## Programs

### Portal Program

Proven cancellation changes the `refund` account layout and several errors and events; see [Proven Cancellation: Client-Visible Changes](docs/proven-cancellation.md) before integrating.

#### Key Instructions:
- `publish` - Create and emit intent on source chain
- `fund` - Fund an intent with reward tokens
- `fulfill` - Execute intent operations and mark as fulfilled
- `prove` - Submit proof of fulfillment from destination chain
- `refund` - Refund after the reward deadline with no applicable proof, on a proven cancellation, or after withdrawal. Portal determines the refund path from the withdrawal marker or returned proof. Refund creates no marker and leaves proofs intact. Each refund sweeps the token triples it is given; repeated refunds sweep the rest.
- `withdraw` - Validate the payout claimant through the prover, transfer rewards, and create the permanent withdrawal marker. Leaves proofs intact
- `close_proof` - Independently reclaim proof rent after withdrawal, or for a validated cancellation at/after the reward deadline
- `cancel` - After `route.deadline`, permanently cancel an unfulfilled intent on its destination. Permissionless. Writes a permanent `FulfillMarker` holding the `CANCELLED` sentinel (a hash-derived, unowned EVM address, byte-identical to EVM `Inbox.CANCELLED`) at the intent's fulfill-marker PDA; `prove` then carries it to the source, where `refund` succeeds before `reward.deadline`.

#### Key Accounts:
- `Vault` - Escrows reward tokens for intent funding
- `FulfillMarker` - Permanent record of an intent's outcome on its destination: the solver's claimant after `fulfill`, or `CANCELLED` after `cancel`. Never closed, so an intent can be fulfilled or cancelled, never both
- `WithdrawnMarker` - Prevents double withdrawals of rewards

### Hyper-Prover Program


#### Key Instructions:
- `init` - The program's upgrade authority initializes the prover once with whitelisted senders
- `handle` - Process incoming Hyperlane messages and create proof accounts
- `prove` - Send proof message via Hyperlane
- `get_proof` - Return `Option<Proof>` for the requested intent hash and destination
- `close_proof(args)` - Close the canonical proof with Portal’s intent-scoped authorization

#### Key Accounts:
- `ProofAccount` - Stores proof data for intent fulfillment
- `Config` - Prover configuration with whitelisted senders

### Polymer-Prover Program

A pull-based prover backed by Polymer's proof network. Unlike Hyper-Prover, nobody calls it directly — a relayer loads a Polymer proof into Polymer's program, then calls this program's permissionless `validate`.

#### Key Instructions:
- `init` - The program's upgrade authority initializes the prover once with whitelisted emitters
- `validate` - CPI Polymer's `validate_event`, mirror the Solidity `PolymerProver.validate` checks, and create a `Proof` PDA idempotently
- `prove` - Emit a `Prove: program: <id>, <hex>` log per intent for the EVM `PolymerProver.validateSolana` side to parse. Capped at 24 intents per call because Solana truncates a transaction's logs at 10 KB while the transaction still succeeds; that budget is shared by every instruction in the transaction, so submit `portal::prove` as the only log-emitting instruction in its transaction, then count the `Program log: Prove: program: <polymer_prover id>, ` lines in `meta.logMessages` against the hashes sent and resubmit any shortfall (`prove` writes no state, so the retry is safe)
- `get_proof` - Return `Option<Proof>` for the requested intent hash and destination
- `close_proof(args)` - Close the canonical proof with Portal’s intent-scoped authorization

#### Key Accounts:
- `ProofAccount` - Stores proof data for intent fulfillment
- `Config` - Prover configuration with whitelisted emitters

### LayerZero-Prover Program

A LayerZero V2-backed prover, both directions. It is a liveness member for the 1-of-N aggregator: a proof from any member is enough to settle.

#### Outbound (two-step)
- `prove` - Gated to Portal's `dispatcher_pda(&layerzero_prover::ID)`. It only commits the batch to a content-addressed `PendingSend` PDA.
- `send_message` - Permissionless and top-level. It CPIs the endpoint's `send`, which nests endpoint, ULN, worker and pricefeed and already fills Solana's 5-frame invoke stack, so it cannot run under `portal::prove` (SIMD-0268, raising the limit, was not active when this shipped).
- `quote_message` - Simulate it to get the fee.

Solvers send `[ComputeBudget, portal::prove, layerzero_prover::send_message]` in one v0 transaction with address lookup tables. A batch holds at most `MAX_INTENTS_PER_PROVE` intents (21, measured with that transaction shape; it uses 62 of the 64 account locks). Executor options are computed on-chain with the EVM gas floor (`200_000 + 50_000·n`).

The margin is thin. The cap assumes one address lookup table and at most 4 DVNs per path; a second lookup table pushes 21 intents over the 1232-byte packet limit. The fallback is to send `portal::prove` and `send_message` in separate transactions; the `PendingSend` commit persists between them.

#### Inbound (executor V2)
- `lz_receive_types_info` and `lz_receive_types_v2` - Executor discovery. `lz_receive_types_info` returns `[store, alt]`, the accounts `lz_receive_types_v2` takes. `lz_receive_types_v2` returns `lz_receive_accounts` (the single source of the account list) compacted against the lookup table the way LayerZero's `compact_accounts_with_alts` does: every account in the table becomes an `AltIndex` locator, and only the per-message `PayloadHash` and `Proof` PDAs stay plain addresses.
- `lz_receive` - CPIs `endpoint::clear` first, checks `sender == peer[src_eid].address` and `ProofData.destination == peer.chain_id`, then creates `Proof` PDAs (identical redelivery is a no-op, a conflicting proof fails with `IntentAlreadyProven`).

EVM `Inbox.prove` batches toward Solana must stay at or below `MAX_PAIRS_PER_MESSAGE` (6). LayerZero's executor refuses delivery transactions over 1220 bytes; on devnet 6 pairs delivered at 1142 bytes and 7 measured 1227 and were refused. The EVM `LayerZeroProver` must pin the Solana pathway's `maxMessageSize` to 392 bytes (`8 + 64 * 6`) so larger batches revert at send. A verified message over the cap is not lost: anyone can execute it with a lean `[compute-limit, lz_receive]` v0 transaction using the program's lookup table (7 pairs: 1079 bytes).

The cap of 6 assumes the executor resolves every static `lz_receive` account through the lookup table recorded by `set_alt`. That table must hold every address `required_alt_addresses` returns: the `Store` PDA, `pda_payer`, the system program, this program's event authority and ID, the endpoint program, the OApp registry, the endpoint settings and event authority, and the endpoint `Nonce` of every configured peer. `set_alt` checks this on-chain and also requires the table to be frozen (no authority) and never deactivated, failing with `InvalidLookupTable`, `LookupTableNotFrozen`, `LookupTableDeactivated` or `LookupTableMissingAddress`. Until a table is recorded, `lz_receive_types_v2` fails with `AltNotSet`.

#### Proof query and cleanup
- `get_proof` - Return `Option<Proof>` for the requested intent hash and destination. Portal's `withdraw` and `refund` (and the aggregator) query it with the tail `[proof]`; query data is ignored.
- `close_proof(args)` - Close the canonical proof with Portal's intent-scoped authorization. Portal's `close_proof` calls it after withdrawal, or for a cancellation at/after the reward deadline, with the cleanup tail `[proof, pda_payer]`; the rent goes back to `pda_payer`, which paid it in `lz_receive`. `withdraw` no longer closes the proof, so cleanup is a separate (permissionless) call.

#### Funding
Proof rent comes from the `pda_payer` reserve because the EVM sender's options carry gas only. An empty reserve makes delivery fail retryably, so monitor its balance. The rent only comes back when Portal's `close_proof` runs for the intent, and nobody but the reserve profits from it, so bundle cleanup with `withdraw` or run it from an operator job; otherwise every settled proof stays a permanent drain on the reserve. `pda_payer` must also be pre-funded before `init_path` / `set_path_config`, since it pays endpoint and ULN rent as the LayerZero delegate.

#### EVM-side configuration
- Whitelist the program's **`Store` PDA** on the EVM `LayerZeroProver` — it is the OApp address LayerZero reports as `origin.sender` — not the program ID.
- Map Solana's EID (30168 mainnet / 40168 devnet) to `CHAIN_ID`.

#### Administration and finalization
`pda_payer` is the LayerZero delegate. `init`, `init_path`, `set_path_config` and `set_alt` are gated on the program's upgrade authority, so finalizing the program is the delegate revocation. The peer set (at most `MAX_PEERS`, 32) is fixed at finalization: `init` takes the whole set at once; more than about 18 peers overflow a v0 transaction's 1232 bytes, so send it as a v1 transaction (up to 4096 bytes; 32 peers fit), and register every chain before finalizing. Every path must be fully pinned (ULN302 send/receive library, explicit DVNs, confirmations, executor; `set_path_config` rejects LayerZero defaults and `NIL_CONFIRMATIONS`, which ULN302 resolves to zero confirmations) and read back before finalizing. An unpinned path after finalization needs a new program ID.
- `set_path_config` runs ULN302 `init_config`, which creates the per-OApp Send/ReceiveConfig accounts and fails once they exist, so each eid's path is set once. While `layerzero_prover` is still upgradeable, a wrong path has two ways out. Either close it and the aggregator (`close.yml`), raise the salt and release again. Or, as was done for mainnet `EcocrTAH…` on 2026-10-14, upgrade it temporarily to a build whose `set_path_config` skips `init_config` once both accounts exist, resend `set_path_config` for each wrong eid, read the paths back, then deploy the release bytecode again; its trailing-zero-trimmed sha256 must equal the release's, or `classify` marks the program Foreign and every later plan fails. That route bypasses the plan, hash and approval, so build each `PathConfig` from the reviewed inputs with every DVN set and confirmation count unchanged, and have it reviewed before sending. Once `layerzero_prover` is final neither works, and `close.yml` refuses a final program: a wrong path needs a new `layerzero_prover` and aggregator at new addresses (raise the salt, release), and the old pair stays deployed.
- The executor and every DVN are named by their **config account**, never their program ID. LayerZero's executor program is `6doghB248px58JSSwG4qejQ46kFMW4AMj7vzJnWZHNZn`; the executor is its config PDA `["ExecutorConfig"]`, `AwrbHeCyniXaQhiJZkLhgWdUCteeWSGaSN1sTfLiY7xK`, which is what LayerZero's own default configs hold. A program ID there makes every send and quote fail. `plan` refuses any executor or DVN of a path it will write that is not its role's config PDA (`["ExecutorConfig"]` or `["DvnConfig"]` under an executable owner), and `plan-finalize` refuses `layerzero_prover` while a live path names one.
- The lookup table recorded by `set_alt` must be frozen (authority removed) and complete (`required_alt_addresses`) before `set_alt`, which rejects anything else. After finalizing, `set_alt` can never replace it.

**Finalization gate.** Before finalizing the program, run one real outbound `send_message` and one inbound executor delivery on every configured mainnet path, then read back every path's `Nonce`, send and receive library, and ULN send/receive and executor config. CI verifies the ULN302 `init_config`/`set_config` account tails, `SendParams`/`QuoteParams` and the `send` account head only against the mock endpoint. A one-off devnet E2E against Base Sepolia (2026-10-08) exercised them against the real endpoint, ULN302, executor and DVN in both directions. The `Deploy` workflow cannot repeat it: devnet now refuses `layerzero_prover`, which takes its peers only from a mainnet EVM release. Every mainnet path therefore needs its own run and read-back.

`layerzero.rs` hand-mirrors LayerZero-v2@9c741e7f (endpoint and ULN IDs, big-endian seeds, discriminators, V2 executor types). The ignored `layerzero_prover_real` test (needs `LZ_ENDPOINT_SO`) checks it against the dumped endpoint binary.

### CCTP-Prover Program

A Circle CCTP V2 generic-message prover, both directions. It is an aggregator member and the preferred prover on fast-attested lanes.

#### Outbound (one step)
- `prove` - Gated to Portal's `dispatcher_pda(&cctp_prover::ID)`. The destination domain must be a configured peer and `data` (the recipient) must be that peer's `CCTPProver`, read from `Config`, so a batch can never be attested toward a chain or contract that will not deliver it. It CPIs `message_transmitter_v2::send_message`, signing as its `["sender_authority"]` PDA, so the message's `sender` is this program ID (the EVM `CCTPProver` whitelists it as `bytes32`). Every send uses `min_finality_threshold = 1000` and the default `destination_caller`, so it is always fast and anyone can relay it. The solver signs a fresh `message_sent_event_data` keypair and pays its rent (reclaimable after 5 days).

A batch holds at most `MAX_INTENTS_PER_PROVE` intents (23, measured on `[ComputeBudget, portal::prove]` as a v0 transaction with one lookup table, `Config` included: 1229 bytes, 3 bytes of headroom). The solver's atomic `[ComputeBudget, portal::fulfill, portal::prove]` for one intent fits one v0 transaction (948 bytes).

#### Inbound
Circle's `receive_message` (relayer-submitted, permissionless) verifies the attestation and CPIs `handle_receive_finalized_message` or `handle_receive_unfinalized_message`. Both check that `remote_domain` is a configured peer, that `sender == peer.sender` and that `ProofData.destination == peer.chain_id`, then create `Proof` PDAs (identical redelivery is a no-op, a conflicting proof fails with `IntentAlreadyProven`). `Proof` rent is relayer-paid: Circle forwards the relayer's tail accounts with their signer flags, so the relayer signs a `payer` there that funds every new `Proof`, and an unsigned `payer` is rejected. Circle's own `authority_pda` reaches the handler signed, so it is rejected as `payer` too; that check is what keeps a relayer from spending anyone else's lamports. A relayer too poor for the rent fails delivery retryably (the nonce stays unused). There is no protocol reserve, so fabricated proofs cost only whoever relays them.

**Finality is an accepted risk.** Both handlers accept a message attested at Circle's confirmed level (1000), because the prover must use fast attestations. A `Proof` is permanent, so if the source chain reorgs a fulfillment away after Circle attested it, the solver can still withdraw that intent's reward. Circle does not cover this: its Fast Transfer Allowance backs fast USDC burns, not generic messages, whose finality Circle leaves to the recipient. The aggregator accepts any one member's proof, so this is the finality floor of every intent routed through an aggregator group that includes `cctp_prover`. The party that could profit from such a reorg is the solver, and Eco is the solver, so this is not an attack path against Eco; in the rare event it happens, it is caught off-chain by reconciling delivered proofs against finalized source events, and Eco acts on it.

EVM `Inbox.prove` batches toward Solana must stay at or below `MAX_PAIRS_PER_MESSAGE` (6; 1183 bytes as v0 with a lookup table and a 2-of-2 attestation). EVM deploys must pin `CCTP_MAX_PAIRS_CONFIG=5:6`. The 49 bytes of headroom is less than one 65-byte attester signature, so a Circle threshold of 3 would cut the cap to 5; re-measure if it changes.

#### Proof query and cleanup
Query tail `[proof]`. Cleanup tail `[proof, rent_recipient]`: `close_proof` refunds the rent to the proof's claimant, who need not sign; any other recipient fails with `InvalidRentRecipient`. A cancelled or zero claimant is not payable (nobody controls the cancellation sentinel, and the zero key is the System Program), so its recipient must sign, and Portal and the aggregator forward that signer flag. A closer could still name a PDA that signs through duplicate-account flag sharing (for example Portal's `proof_closer`), which only forfeits the rent.

#### Administration and finalization
`init` is one-shot and gated on the program's upgrade authority. It writes at most `MAX_PEERS` (32) peers `{domain, chain_id, sender}`; past about 19 peers (21 if payer equals authority) it needs a v1 transaction. Finalizing the program fixes the peer set, so `init` must run first. The mainnet `Deploy` workflow sends it with every CCTP peer of the pinned EVM release and reads the config back ([Deploying a release](#deploying-a-release)), and `Finalize` refuses `cctp_prover` until that config exists. A relayer builds the `receive_message` account list with `cctp::receive_message_instruction`, using the lookup table from `cctp::receive_lookup_table_addresses()`; the event-account rent is reclaimable after 5 days via Circle's `reclaim_event_account`, while `used_nonce` rent is not.

### Local-Prover Program

A prover implementation for same-chain intents (e.g., Solana to Solana transactions).

#### Key Instructions:
- `prove` - Create Proof accounts (called by Portal's dispatcher PDA or Flash-Fulfiller's prove authority PDA)
- `get_proof` - Return `Option<Proof>` for the requested intent hash and destination
- `close_proof(args)` - Close the canonical proof with Portal’s intent-scoped authorization; rent goes to the signing payer

### Flash-Fulfiller Program

Atomic flash-fulfillment orchestrator for same-chain solvers.

#### Key Instructions:
- `set_flash_fulfill_intent` - Pre-store a route + reward under a PDA indexed by intent hash
- `flash_fulfill` - Atomically prove, withdraw, fulfill, and sweep leftovers to a user-supplied claimant
- `prove_and_withdraw` - Prove and withdraw to a solver signer, paired with a separate top-level `portal.fulfill` in the same transaction

#### Split fulfillment for deep CPI routes

Use `prove_and_withdraw({ route_hash, reward })` when a route needs the CPI frame
otherwise occupied by `flash_fulfill`. Build one transaction containing:

1. `ComputeBudgetInstruction::request_heap_frame(256 * 1024)` (required for every flash-fulfiller instruction), plus the compute-unit limit and price.
2. Any needed ATA creation instructions for the solver's reward mints and for token accounts the route pays into.
3. `flash_fulfiller.prove_and_withdraw`, signed by the payer and solver. As with `flash_fulfill`, set `local_prover_program` to the prover you trust, such as your configured local prover: provers are pluggable, and portal only requires it to equal `reward.prover`.
4. `portal.fulfill`, signed by the payer and the same solver, with the full route. Its `executor` must be writable when `route.native_amount > 0`.

`portal::accounts::Fulfill` does not declare `executor` as `mut`, so Anchor's
generated metas leave it read-only. When `route.native_amount > 0`, portal's
`fund_executor` transfers lamports into it, and `fulfill` fails with
`PrivilegeEscalation` unless the client marks it writable:

```rust
let mut accounts = portal::accounts::Fulfill { /* ... */ }.to_account_metas(None);
accounts[2].is_writable = route.native_amount > 0; // executor
```

A route whose call accounts already pass the executor writable is unaffected; split
routes often have no calls, so there the fixup is required
(`native_route_fails_without_writable_executor_meta`).

The new instruction takes only the route hash and reward. Its remaining accounts
are `(intent_vault_ata, solver_ata, mint)` triples, one per unique reward mint in
`Reward::token_amounts()` order. Native rewards go directly to the solver. Fulfill
spends from the solver's accounts, leaving the spread there without a sweep.

`prove_and_withdraw` fails with `RewardNotPaidInFull` (6011) unless the vault holds
the full reward and the solver receives all of it, so a reward mint that charges a
transfer fee cannot settle on this path.

Before either CPI, the guard reads the runtime Instructions sysvar and requires
another top-level instruction with the portal program ID, the generated Fulfill
discriminator, the same intent hash, the same solver signer at account 1, and the
derived fulfill marker at account 3. A nested fulfill cannot satisfy it. An earlier
top-level fulfill is also allowed because it has already succeeded; a later failure
rolls back both instructions. Portal validates the full route and its execution.
The guard does not require adjacency or constrain fulfill's claimant to the solver;
the new proof's claimant and reward recipient are always the solver.

Withdraw leaves the proof open, as on every path. The payer reclaims the 48-byte proof
account's rent-exempt minimum (894,080 lamports on mainnet as of 2026-11-20) with
`portal.close_proof` and the local-prover cleanup tail
`[proof, payer]`, the payer signing. After withdrawal the call is permissionless and
the rent goes to whichever payer signs it, so send it in the same bundle as the settlement, or right after it; it adds
217 bytes, more than the settlement packet's headroom below, so it needs its own
transaction.

Clients must fit the whole transaction into one 1,232-byte v0 packet and 64 account
locks. The venue tests in `prove_and_withdraw.rs` measure that client shape (compute
limit and price, heap frame, creation of the solver's reward ATA and the recipient's
output ATA, `prove_and_withdraw`, then `fulfill` with one venue call behind a
one-frame engine stand-in) against real Helium treasury, stabble stable-swap and
Meteora DAMM v1 binaries: 1,192, 1,199 and 1,204 bytes with 31, 35 and 38 account
locks. Across 25 runs per route they used 349,697–438,715 compute units, at least
161,285 under the 600,000 the transaction requests. PDA bump searches move the count,
and the intent's salt chooses them (about 3,000 units per failed bump of a PDA derived
twice), so set the limit from a simulation of the actual intent. Their lookup table
holds only what a solver
can keep before an intent exists: programs, PDAs, mints, venue accounts and the
solver's own reward ATA. An account left static costs 31 bytes more than one loaded
through the table, against 28–40 bytes of headroom; that headroom is also all the room
for an engine's own accounts and data beyond the stand-in. This path removes a CPI
frame and does not provide an intent buffer; the existing `flash_fulfill` and buffer
instructions remain available without changes.

The guard's match is compiled in from the portal crate; see
[flash-fulfiller / portal ABI coupling](CLAUDE.md#flash-fulfiller--portal-abi-coupling)
before changing portal's `Fulfill` layout.

#### Key Accounts:
- `FlashFulfillIntentAccount` - Optional buffer holding the route + reward for hash-based invocation
- `flash_vault` - Program-owned PDA that holds rewards and acts as solver/claimant during the atomic flow

### Proof-Helper Program

A helper program used by Hyperlane message construction in tests and off-chain tooling.

### Aggregator-Prover Program

- `init()` — the upgrade authority initializes immutable `Config` once with 1–8 unique executable prover IDs. A different set requires another deployment.
- `get_proof(args)` — query any subset of configured members in caller order using variable-length account groups; return the first proof, or `None` only if every configured member was queried and has none.
- `close_proof(args)` — forward Portal's intent-scoped signer to every supplied member; each leaf closes its own proof and applies its rent-recipient policy.

The aggregator has no `aggregate`, `prove`, proof account or proof event. Destination dispatch and source delivery use concrete provers. A returned fulfillment proof blocks refund until withdrawal; cancellation evidence permits immediate refund. Listeners track concrete prover events and identify the member when requesting settlement.

The trust floor is the weakest configured prover. Initialize and review the exact member set before finalizing deployment; executable status alone does not establish trust or interface compatibility. Members supply their own account layouts and query data; account groups have explicit lengths.

See [Proof queries and cleanup](docs/prover-interface.md) for account order, proof query semantics, refund paths and the breaking client changes.

## Testing

### Test Structure

- **Unit Tests**: Located in `#[cfg(test)]` modules within source files
- **Integration Tests**: Located in `integration-tests/tests/`
- **Golden Tests**: Used for consistent output validation

### Test Categories

#### Integration Tests:
- `publish.rs` - Intent creation and publishing
- `fund.rs` - Intent funding workflows
- `fulfill.rs` - Intent fulfillment workflows
- `prove_hyper_prover.rs` - HyperProver proof generation
- `prove_local_prover.rs` - LocalProver proof generation
- `withdraw.rs` - Reward withdrawal flows
- `refund.rs` - Intent refund workflows
- `handle.rs` - Hyperlane message handling
- `close_proof_hyper_prover.rs` - HyperProver proof cleanup
- `close_proof_local_prover.rs` - LocalProver proof cleanup
- `init_hyper_prover.rs` - HyperProver initialization
- `aggregator_prover.rs` - Prover configuration, generated event IDL, Hyperlane delivery and Polymer validation through aggregation and Portal withdrawal (native/SPL/Token-2022), competing proofs, and atomic Polymer validation/aggregation. Bridge verification uses the local dummy ISM and mock Polymer program.
- `flash_fulfill.rs` - Atomic flash-fulfillment flows
- `set_flash_fulfill_intent.rs` - Flash-fulfillment intent buffer writes
- `pay_for_gas.rs` - Hyperlane gas payment via proof-helper
- `init_polymer_prover.rs` - PolymerProver initialization
- `validate_polymer_prover.rs` - PolymerProver proof validation
- `prove_polymer_prover.rs` - PolymerProver reverse-direction log emission
- `close_proof_polymer_prover.rs` - PolymerProver proof cleanup
- `validate_polymer_prover_real.rs` - Ignored smoke test against Polymer's real deployed program
- `init_layerzero_prover.rs`, `prove_layerzero_prover.rs`, `send_layerzero_prover.rs`, `lz_receive_layerzero_prover.rs`, `lz_receive_types_layerzero_prover.rs`, `close_proof_layerzero_prover.rs` - LayerZeroProver admin, outbound commit/send, inbound executor flow, receive-types discovery, `get_proof` (direct and through the aggregator) and Portal `close_proof` cleanup (against `mock-layerzero-endpoint`)
- `layerzero_prover_batch_limits.rs` - Pins the outbound and inbound batch ceilings
- `layerzero_prover_real.rs` - Ignored test (needs `LZ_ENDPOINT_SO`) checking the hand-mirrored endpoint CPIs against LayerZero's dumped deployed binary
- `*_cctp_prover.rs`, `cctp_prover_batch_limits.rs` - CCTPProver admin, outbound `prove`, inbound delivery and the batch and peer-set ceilings (against Circle's dumped `message_transmitter_v2`)

#### Test Patterns:
```rust
#[test]
fn test_intent_fulfillment() {
    let mut ctx = common::Context::default();

    // Setup intent and accounts
    let intent = ctx.rand_intent();

    // Execute fulfillment
    let result = ctx.fulfill_intent(&intent);

    // Verify success
    assert!(result.is_ok());
}
```

### Running Specific Tests

```bash
# Run portal-specific tests
cargo test fulfill

# Run hyper-prover tests
cargo test prove_hyper_prover

# Run with specific pattern
cargo test invalid_dispatcher
```

## Deployment

### ⚠️ CRITICAL: Mainnet Feature Flag

**IMPORTANT**: When deploying to mainnet, you **MUST** use the `mainnet` feature flag. This changes critical program configurations including Hyperlane mailbox addresses and other network-specific settings.

#### ❌ Wrong (Will fail on mainnet):
```bash
anchor build                    # Missing feature flag!
anchor deploy --provider.cluster mainnet
```

#### ✅ Correct (Required for mainnet):
```bash
anchor build --features mainnet    # REQUIRED for mainnet
anchor deploy --provider.cluster mainnet
```

### Feature Flag Details

The `mainnet` feature flag is defined on every production program (`portal`, `intent-chainer`, `hyper-prover`, `local-prover`, `aggregator-prover`, `flash-fulfiller`, `proof-helper`, `polymer-prover`, `layerzero-prover`, `cctp-prover`):

```toml
[features]
mainnet = []
```

When `mainnet` feature is enabled, it changes:
- Hyperlane mailbox program addresses
- Network-specific configurations
- Security parameters

### Deployment Commands

#### Localnet (Development):
```bash
# Build and deploy for localnet (includes dummy-ism for testing)
anchor run build-localnet
anchor deploy

# Or use cluster-specific deployment
anchor deploy --provider.cluster localnet
```

#### Devnet and Mainnet

The committed `declare_id!`s are placeholders, so devnet and mainnet deploy only from a release. Follow [Deploying a release](#deploying-a-release).

#### Network-Specific Program Configuration

The `Anchor.toml` file includes network-specific program configurations:

- **Localnet**: Includes the localnet-only test programs — `dummy-ism`, `mock-polymer-prover`, `mock-layerzero-endpoint`, `malicious-prover`, `malicious-proof-closer`
- **Devnet** / **Mainnet**: Exclude the localnet-only test programs (production-like / production only)

What keeps them out of devnet/mainnet artifacts is not the `[programs.<cluster>]` registration — that only maps names to IDs — but the explicit `--program-name` enumeration in `Anchor.toml`'s `build-devnet` / `build-mainnet` scripts and the `RELEASED_PROGRAMS` list `release.yml` copies assets by.

```toml
[programs.localnet]
aggregator-prover = "..."
dummy-ism = "..."              # localnet-only test program
mock-polymer-prover = "..."    # localnet-only test program
mock-layerzero-endpoint = "..."  # localnet-only test program
malicious-prover = "..."       # localnet-only test program
malicious-proof-closer = "..." # localnet-only test program
flash-fulfiller = "..."
hyper-prover = "..."
intent-chainer = "..."
local-prover = "..."
polymer-prover = "..."
layerzero-prover = "..."
cctp-prover = "..."
portal = "..."
proof-helper = "..."

[programs.devnet]
aggregator-prover = "..."
flash-fulfiller = "..."
hyper-prover = "..."
intent-chainer = "..."
local-prover = "..."
polymer-prover = "..."
layerzero-prover = "..."
cctp-prover = "..."
portal = "..."
proof-helper = "..."
# localnet-only test programs excluded

[programs.mainnet]
aggregator-prover = "..."
flash-fulfiller = "..."
hyper-prover = "..."
intent-chainer = "..."
local-prover = "..."
polymer-prover = "..."
layerzero-prover = "..."
cctp-prover = "..."
portal = "..."
proof-helper = "..."
# localnet-only test programs excluded
```

### Environment Configuration

Update `Anchor.toml` for different environments:

```toml
[provider]
cluster = "localnet"  # or "devnet", "mainnet"
wallet = "~/.config/solana/id.json"
```

## Agent operations skills

| Skill | Use |
|---|---|
| [`eco-routes-svm-release`](skills/routes-svm-release/SKILL.md) | Prepare or publish a release; inspect version ancestry, build provenance and assets. |
| [`eco-routes-svm-deploy`](skills/routes-svm-deploy/SKILL.md) | Plan or execute selected deployment; reconcile interrupted runs and remote verification; separately authorized lifecycle operations. |

Invoke the name in your agent, or ask it to read the linked `SKILL.md` from this checkout. Invocation is not authorization to publish, dispatch, fund, deploy, upgrade, finalize or close.

Bodies live here; [`eco/skills`](https://github.com/eco/skills#install) registers and symlinks them. Merge the owning skill PR before its registry mapping. Install the registry's prerequisite first: `yq`, or the `python3` on `PATH` with PyYAML. The following clones are for fresh checkouts only; reuse existing checkouts containing the skills instead of cloning again.

```bash
export ECO_GIT_ROOT="${ECO_GIT_ROOT:-$HOME/Git}"
mkdir -p "$ECO_GIT_ROOT"
git clone git@github.com:eco/eco-routes-svm.git "$ECO_GIT_ROOT/eco-routes-svm"
git clone git@github.com:eco/skills.git "$ECO_GIT_ROOT/skills"
map="$(mktemp)"
cat > "$map" <<'YAML'
version: 1
skills:
  - name: eco-routes-svm-release
    repo: eco/eco-routes-svm
    path: skills/routes-svm-release
  - name: eco-routes-svm-deploy
    repo: eco/eco-routes-svm
    path: skills/routes-svm-deploy
YAML
make -C "$ECO_GIT_ROOT/skills" resolve MAP="$map"
# Inspect ~/.claude/skills and ~/.agents/skills for conflicting names first.
make -C "$ECO_GIT_ROOT/skills" install MAP="$map"
rm "$map"
```

The installer resolves `$ECO_GIT_ROOT/eco-routes-svm`; an existing differently named checkout can be renamed or symlinked at that path. Do not clone a second copy just to fix its basename. The installer can replace existing symlinks; it refuses real files/directories. Override `SKILLS_DIR` and `AGENTS_SKILLS_DIR` for isolated installation. Without a focused `MAP`, every service checkout in the full registry must resolve before anything installs.

## Release

Releases are published via the manual `Release` GitHub Actions workflow (`.github/workflows/release.yml`) — there is **no auto-release on push to `main`**. To cut a release, open the Actions tab on GitHub, click **Run workflow** and untick **dry_run**. A dry run (the default) computes the version, derives the program IDs and builds every asset, but publishes nothing: no release, tags or branches. Either way the run summary shows the version and each program's address, and a dry run uploads the would-be assets (`.so` files, IDLs and `program-ids.json`; no script or keypairs) as a workflow artifact. A dry run uses the same secret, so it needs the same `release` environment approval, and its addresses are exactly what a real release from that commit and unchanged secret would publish.

### Release branches

- Dispatch on `main` for the next minor or major. `main` can also patch its last tagged line until the exact `releases/X.Y.x` branch exists.
- For an early hotfix, create `releases/X.Y.x` at the latest published `vX.Y.Z` source tag, not `deploy/vX.Y.Z`. Merge only fixes through PRs, dispatch on that branch, and forward-port fixes to `main`. The branch must reach a tag on its own line; feature and breaking bumps are refused.
- Before `main` publishes a new line, the workflow creates the previous line's missing branch at its highest published stable source tag, even if the tag is not on `main`. It never moves an existing branch. A missing stable publication or failed branch creation blocks promotion. A first release has no previous line; the documented `v0.1.0` seed also skips the freeze if no stable release has ever been published.
- Before dispatching a promotion that needs a new maintenance branch, confirm required CI passed on the exact commit behind that published source tag. The candidate and `deploy/vX.Y.Z` checks do not count. Dry runs do not attempt branch creation.
- Older branches run their own workflow at dispatch. Before the first hotfix, backport the release workflow policy, `.releaserc.json`, and `scripts/release-policy.mjs` via a reviewed non-releasing `ci:` commit. Preserve the branch's toolchain pins. If the branch lacks the latest published source tag in its ancestry, stop: a squash merge cannot add that ancestry. Maintainers must first arrange a reviewed merge commit under compatible merge rules. Do not reset the branch or move the tag.
- Do not cut maintenance branches manually while Release is active. The workflow rechecks ownership before publishing, but that check and a manual branch cut are not atomic.
- Older-line patches leave GitHub Latest unchanged. A hotfix on `main`'s current tagged line can become Latest.
- If a promotion fails after freezing, leave the branch in place. It owns patches on the previous line. If a run fails after pushing version tags, inspect the tags, release and assets before retrying; a fresh dispatch cannot resume an already-tagged version.

### What gets published

Each release attaches every production program's bytecode (the verifiable build, from `solana-verify build` in the pinned image) and IDL, built once per cluster, as downloadable assets on the GitHub Release:

```
dist/program/mainnet/<program>.mainnet.so    dist/idl/mainnet/<program>.mainnet.json
dist/program/devnet/<program>.devnet.so      dist/idl/devnet/<program>.devnet.json
```

plus `program-ids.json`, recording each program's `address`, `seed`, `salt` and `dependencies` (the released programs whose IDs it compiles in, plus the aggregator's members; see [Program IDs](#program-ids)).

Mixed releases also attach `deployment-policy.json`, for example `{"nondeployable_programs":["portal"]}`. Listed programs are inherited artifacts: keep their existing manifest entries and binaries unchanged. Inherited release IDLs may update only `metadata.version` to the new release version; their existing on-chain IDLs remain untouched. Selecting an inherited program, explicitly or through `all`, fails before deployment or key derivation. A missing policy preserves legacy all-program behavior. Keep the full `program-ids.json`; dependencies must remain available for read-only compatibility checks.
The same restriction applies to Finalize and Close: on a mixed release, name only new programs such as `intent_chainer`; `all` is refused.

`<program>` is each of `portal`, `intent_chainer`, `hyper_prover`, `local_prover`, `aggregator_prover`, `flash_fulfiller`, `proof_helper`, `polymer_prover`, `layerzero_prover` and `cctp_prover`. Every program's bytecode depends on the `mainnet` feature, so deploy the `.mainnet.so` to mainnet and the `.devnet.so` to devnet. The `hyper_prover`, `polymer_prover` and `proof_helper` IDLs embed feature-gated addresses (Hyperlane mailbox, Polymer program, IGP); the other IDLs are identical across clusters but are published under both names for uniformity.

Assets are attached flat, so the downloadable names are the basenames above (e.g. `polymer_prover.mainnet.so`); the `.mainnet` / `.devnet` infix is what keeps the two sets from colliding.

### Program IDs

The `declare_id!`s in source are placeholders and never change. A release's real IDs are derived by `scripts/program-keypairs.mjs` (zero-dependency, Node 22) from the release secret, the program's lib name and a seed, then ground to an `Eco` prefix (about 57,000 attempts, ~1.5 s per program). Mainnet and devnet share the IDs. The seed hashes:

- the program's salt from `scripts/program-salts.json` (0 when absent);
- its placeholder build on both clusters;
- the seed of every released program whose ID it compiles in (its Cargo dependencies, followed through shared workspace crates) and, for the aggregator, of its members (`AGGREGATOR_MEMBERS` in the script; the deployer derives the same members, and both must equal the set passed to `init`).

So a program keeps its address while its bytecode and salt are unchanged, and anything that moves a program also moves everything that depends on it. A toolchain, Anchor, Solana or dependency bump changes bytecode, so it usually moves every program.

**Salts re-roll an address without a code change.** Raise a program's salt when its address must not be reused: its `init` config is wrong, or its configuration changes (whitelisted senders or emitters, aggregator members), since a live address keeps its original config forever. Only ever raise a salt: lowering it returns to an old address and its old config.

The release job builds the placeholders, derives the IDs (it writes no keys), rewrites every `declare_id!` on the runner, rebuilds, and checks each IDL's `address`. Bytecode is always built with `solana-verify build` in the image pinned by digest in `VERIFY_IMAGE` (`release.yml`), so the published `.so` files are exactly what `verify-from-repo` reproduces and what gets deployed; v2.1.1's mainnet programs are byte-identical to builds in that image. Since SIMD-0500 the loader deploys only sBPF v3, so that build and `verify-from-repo` pass `--arch v3`, and `reproduce.yml` rebuilds each tag with the arch its own `verifiable-build.sh` used (none, the v0 image default, before v3) with each program's `tools-version = "v1.53"`; the build fails on any other ELF `e_flags`; before tagging or publishing, `scripts/sbpf-gate.sh` checks every `.so` against each cluster's loader rule (Agave 4.5.x, read from live finalized feature state, failing closed on an unmirrored cluster version or lookup error); and `deploy.yml` runs the same gate from the dispatch ref (not the tag's scripts) on the selected programs before planning or writing, while `deploy-step.sh` still refuses a non-v3 EM_BPF `.so`. IDLs come from `anchor idl build`. Before publishing it pushes a `deploy/v<version>` tag: one commit on top of `v<version>` that only rewrites the `declare_id!`s (public keys), which `solana-verify verify-from-repo` rebuilds. `main` and the `releases/*` branches never contain it, and CI does not test it, since the PDA goldens are pinned to the placeholder IDs. Cargo.toml versions are not bumped before building, because a bump changes the bytecode of every dependent of `eco-svm-std`; the IDLs' `metadata.version` is set afterwards.

The manual `Reproduce` workflow (`.github/workflows/reproduce.yml`) rebuilds the given source tag and compares it with the chain. Resolve an actual ID-bearing source tree first: normal `v<version>` tags, including `v3.1.0`, can contain placeholders; `deploy/v<version>` is intended to carry the production declarations, but historical tags require provenance checks too. It uses the toolchain and `VERIFY_IMAGE` pinned in that tree's `release.yml`, then requires each rebuilt `.so` hash to match the deployed program and each IDL to match its canonical on-chain IDL byte-for-byte. A whole-tree rebuild is not a mixed-release validator: inherited binaries can have older source provenance and inherited release IDLs can differ only in version from on-chain IDLs. Do not enable `upload` to overwrite inherited artifacts. Dispatch and especially `upload` require explicit authorization; `upload` attaches reproduced binaries/IDLs to the versioned release and is not read-only.

The secret is `PROGRAM_KEYPAIR_SECRET` (hex, at least 32 bytes, e.g. `openssl rand -hex 32`), stored in the `release` GitHub environment and the team vault. Anyone holding it can deploy at any release's addresses, and changing it moves every program. Repository settings that protect it:

- The `release` environment allows `main` and `releases/*`, requires reviewers and prevents self-review. Maintenance branches can also be created manually.
- The branch ruleset requires reviewed PRs for updates and passing checks on the tagged source commit for branch creation. Review the workflow on the selected release branch before dispatching.
- Before publication, verify tag-update and tag-deletion protection for `v*` and `deploy/*`.

### Deploying a release

Three manual workflows take a published release to devnet or mainnet. Each is one dispatch with two jobs: `plan` reads the chain and writes the plan to its job summary without approval or keys; the second job waits for the `release` environment's approval, plans again, and writes only if that plan's hash equals the one the reviewer approved. Rejecting the job is the dry run: nothing is written.

Runs on one cluster never overlap: a dispatch waits while another run on that cluster is in progress, including one waiting for approval. GitHub keeps only one waiting run per cluster, so a newer dispatch cancels an older waiting one, which has written nothing; dispatch it again once the cluster is free.

| Workflow | Does |
|---|---|
| `Deploy` (`deploy.yml`) | deploys, initializes, reads back and verifies selected programs, and leaves new programs upgradeable for testing |
| `Finalize` (`finalize.yml`) | makes the tested programs immutable, dependencies first |
| `Close` (`close.yml`) | closes the upgradeable programs of an abandoned release, returning their rent |

**Prerequisites**

- The release exists (`v<version>` and its `deploy/v<version>` tag). On mainnet, a published `eco/eco-routes` release must pin this exact release: its `release-manifest.json` names this version under `svm.version` and the hash of this release's `program-ids.json` under `svm.programIdsSha256`. Its EVM/Tron contracts do not need to be deployed yet; their addresses are fixed by that release.
- The workflows build the deployer and run `scripts/deploy-step.sh` from that `deploy/v<version>` tag, not from `main`: a release cut before this pipeline existed cannot use it, and a fix to the pipeline reaches deploys only through a new release. Each workflow file itself, including its input validation, runs from the ref it is dispatched from: dispatch from `main`. A deploy tag from before the EVM-release deployer (`v3.4.0` and earlier) cannot plan mainnet, since its deployer rejects `--evm-assets`.
- GitHub environment `release` (shared with the release workflow and both clusters) allows `main` and `releases/*`, requires reviewers, and prevents self-review. The second job still needs approval after the plan is visible.
- The deployer, `Cx92mzUNNr7mazZmuB5uTZtaYPNDFs6RwKVYF2hC7kH3`, holds SOL on the target cluster. A fresh deploy of every program takes about 20 SOL: about 16 SOL of program rent, locked for good once the programs are final, plus the largest buffer (refunded), the reserve top-ups and transaction fees, which grow with `compute_unit_price`. The plan step estimates this from the release and the chain and fails if the balance is short.
- Environment secrets (approved job only): `PROGRAM_KEYPAIR_SECRET` (the release secret; deploy only) and `DEPLOYER_KEYPAIR` (JSON keypair; pays and is every new program's upgrade authority until it is finalized or closed).
- Repository secret `ALCHEMY_API_KEY` (an Alchemy app with Solana mainnet and devnet enabled; both jobs use `https://solana-<cluster>.g.alchemy.com/v2/<key>`) and repository variable `DEPLOYER_ADDRESS` (the deployer's public key, which the plan job plans for; the approved job plans for the key it holds, so a mismatch stops it). The RPC URL is redacted from logs and the uploaded artifact.

**Inputs**

| Input | Notes |
|---|---|
| `version` | Release version, no `v` |
| `cluster` | `devnet` or `mainnet`; selects the Alchemy endpoint |
| `programs` | `all` (default) or comma-separated lib names, e.g. `intent_chainer`. Unknown, duplicate, empty and policy-forbidden selections fail. Dependencies are validated read-only, never added to the write set |
| `evm_version` | Mainnet, required: the `eco/eco-routes` release, no `v`, that pins this release. Every EVM/Tron peer comes from it. Devnet refuses it |
| `polymer_emitters` | Comma-separated EVM addresses of the EVM PolymerProver. The EVM release deploys no Polymer prover, so this stays an input |
| `layerzero_paths` | Mainnet with `layerzero_prover` selected: JSON, one Solana-side path per LayerZero peer of the EVM release, see below. Must be empty otherwise; devnet refuses it |
| `hyper_reserve_lamports`, `layerzero_reserve_lamports` | Top-ups for each prover's `pda_payer`, default `0`. Only the shortfall is sent; a balance is never reduced. The plan fails unless the LayerZero reserve covers the endpoint and ULN accounts its paths still need (about 0.036 SOL per peer) and stays rent-exempt; the summary shows both |
| `compute_unit_price` | Micro-lamports per compute unit, default `0` (none). Program deploys take it per compute unit; `apply` turns it into each v1 transaction's priority fee, price × 1.4M compute units. Part of the plan hash, and the funding estimate includes the priority fees it adds; deploy and `apply` take it from the plan |

**EVM/Tron peers.** Both mainnet jobs download `release-manifest.json` and `SHA256SUMS` from the published `eco/eco-routes` release `v<evm_version>`. Before reading the chain, the plan verifies the manifest against `SHA256SUMS` and checks that `svm.repository` and `svm.version` pin this SVM release and `svm.programIdsSha256` matches its local `program-ids.json`. The Hyperlane senders, LayerZero peers (`eid`, address, `chain_id`) and CCTP peers (`domain`, `chain_id`, sender) come from the manifest's `svm.readiness` rows. These are the expected values the EVM release gate checked before publishing. Each prover's rows must name that prover's config account. The plan binds the EVM version and manifest hash; changing the manifest before the approved job re-plans changes the hash and stops the run.

**Devnet** has no EVM release, so it refuses `hyper_prover`, `layerzero_prover`, `cctp_prover` and `aggregator_prover` (whose members they are) before reading the chain, and refuses `evm_version` and `layerzero_paths`. `programs=all` includes those provers, so on devnet it always fails; select the peerless programs explicitly, e.g. `portal,intent_chainer,local_prover,flash_fulfiller,proof_helper,polymer_prover`.

Only selected programs require configuration inputs. Inputs for a selected program that is already live are not written, but are still hashed and compared with its on-chain config. The plan also rejects any selected peer set the program's own `init` would: more than 20 hyper senders or Polymer emitters, a LayerZero peer with a zero `eid`, `chain_id` or address, or a `chain_id` another peer already uses, and a CCTP peer set that `cctp_prover`'s `init` would refuse (domain 5, Solana's own; a zero or Solana `chain_id`; a zero sender; a repeated domain or `chain_id`; more than 32 peers).

`layerzero_paths` maps each LayerZero EID of the EVM release to its path and must name exactly those EIDs. `required_dvn_count` must equal `required_dvns`; `optional_dvn_count` `255` means no optional DVNs (`0` would fall back to LayerZero's defaults and is rejected). DVN lists must be strictly ascending by public key, or the plan is rejected:

```json
{
  "30184": {
    "send_uln": {
      "confirmations": 15,
      "required_dvn_count": 2,
      "optional_dvn_count": 255,
      "optional_dvn_threshold": 0,
      "required_dvns": [
        "11111111111111111111111111111112",
        "11111111111111111111111111111113"
      ],
      "optional_dvns": []
    },
    "receive_uln": {
      "confirmations": 15,
      "required_dvn_count": 2,
      "optional_dvn_count": 255,
      "optional_dvn_threshold": 0,
      "required_dvns": [
        "11111111111111111111111111111112",
        "11111111111111111111111111111113"
      ],
      "optional_dvns": []
    },
    "executor": {
      "max_message_size": 10000,
      "executor": "11111111111111111111111111111114"
    }
  }
}
```

The addresses above are placeholders; use the DVN and executor addresses LayerZero publishes for the Solana pathway to that peer, taking each worker's config account rather than its program (mainnet executor: `AwrbHeCyniXaQhiJZkLhgWdUCteeWSGaSN1sTfLiY7xK`; a DVN's config is what LayerZero's default ULN configs list). `plan` checks each one on chain. `cctp_prover`'s `init` carries every peer in one v1 transaction (32 peers fit; past about 19 they would not fit a v0 one).

**1. Plan.** Dispatch the workflow with the inputs and `programs`. The `plan` job checks selected release assets against `program-ids.json`, refuses an RPC whose genesis hash differs from the selected cluster's, and validates selected programs plus their dependency closure against the chain. Unselected dependencies must already be deployed with matching bytecode; a missing or incompatible dependency fails before any write. The summary shows selected actions, the deployer's address, balance and estimated cost. Nothing is written on chain. Insufficient funding fails before approval; fund the deployer and dispatch again.

If Deploy planning fails, use the `failed-plan-v<version>-<cluster>` artifact for redacted diagnostics. For loader preflight failures and accepted remote verification jobs, follow the [deployment recovery guide](skills/routes-svm-deploy/references/recovery.md).

**2. Review the summary** of the `plan` job. Check every program's status, the inputs as normalized, and the actions planned (deploy, init steps, verify). Statuses:

| Status | On chain | Plan |
|---|---|---|
| New | no account | deploy, initialize, verify |
| Partial | bytecode equals the release, authority is the deployer | resume: finish what is missing, then verify |
| Live | bytecode equals the release, immutable, config equal to the inputs | skip |
| Closed | the program account, its programdata closed | the run fails: the address is burned (see [Recovery](#recovery)) |
| Foreign | anything else, including lamports someone sent to the program or programdata address | the run fails: someone else holds the address, and the other programs would trust it |

The hash covers the canonical `selected` names, deployment policy, observed release metadata and binaries, the cluster's genesis hash, the deployer's key, selected inputs and on-chain facts. `apply`, IDL uploads and verification cannot expand that selection.

**3. Approve** the `deploy` job, or reject it to stop. Once approved it plans again and fails without writing if the hash differs from the approved plan's (the chain changed while it waited); otherwise it:

1. derives only selected program keypairs and deploys each selected new program (upgrade authority: the deployer); dependency keys are never derived;
2. funds selected reserves and runs selected `init` steps, skipping accounts already equal to the inputs. Every `init` needs the upgrade authority, so none can run after that program is final;
3. reads selected configs back and compares them with the inputs, then uploads selected canonical IDLs; any difference fails the run;
4. verifies only selected programs with `solana-verify` (and submits the remote job on mainnet), while the deployer can sign the verification record, and fails unless the rebuild matches deployed bytecode;
5. deletes the keys and uploads the deploy record (`plan.json` and the logs; `apply.log` lists every config as read back) as artifact `deploy-v<version>-<cluster>`.

New programs stay upgradeable after the run, so they can be tested end to end first. Unselected programs receive no deploy, init, reserve, IDL or verification writes.

#### Finalizing

After testing, dispatch `Finalize` with `programs` set to `all` or a comma-separated list (for example `portal,hyper_prover,polymer_prover`), review its plan, then approve the `finalize` job. It runs `--final` on each selected upgradeable program, each after the programs it depends on, and skips programs already final or closed. The summary shows the on-chain configs that become permanent. The plan refuses a program that:

- is not deployed, was closed, or is not initialized (`hyper_prover`, `polymer_prover`, `aggregator_prover`, `layerzero_prover`, `cctp_prover`);
- has no verification record uploaded by the deployer (the deploy run's verify step writes it);
- depends on a program that would stay upgradeable: `aggregator_prover` before its members, and any prover before `portal`. Dependencies come from the release's `program-ids.json`;
- is `layerzero_prover` without its full setup on chain (every peer's path and the frozen lookup table). Finalizing it also revokes the `pda_payer` delegate, so wait for the manual gate in [Administration and finalization](#administration-and-finalization).

#### Closing

`Close` closes upgradeable programs of an abandoned release (`programs`: `all` for every upgradeable one, or a list) and returns their rent to the deployer, each before the programs it depends on. Programs already closed are skipped, so a run that stopped part-way can be dispatched again with the same `programs`. It is irreversible: the loader never redeploys a closed program ID, so a redeploy needs the program's salt raised and a new release. Lamports held by the program's own accounts stay locked for good, because only the program can sign for them: the `hyper_prover` and `layerzero_prover` `pda_payer` reserves (shown in the summary) and the LayerZero endpoint and ULN account rent. The plan refuses a final program, and any program a final one depends on.

#### Recovery

- **Failed or cancelled run.** Reconcile transactions, chain state, IDL, verification and cleanup before retrying; see the [deployment recovery skill](skills/routes-svm-deploy/references/recovery.md). If authorized writes remain, fix the cause and dispatch a fresh reviewed plan. A status-check failure alone does not justify replaying completed deployment or verification writes. Selected runs clean only their fresh buffers; legacy full-manifest runs without a policy use deployer-wide buffer cleanup. Temporary keys are deleted after cleanup even if cleanup fails.
- **Buffer cleanup RPC failure.** Before each selected upload, `out/buffers.txt` records the program name and fresh buffer's public address. That public record survives key deletion in the uploaded deploy artifact, so a cleanup failure does not lose the buffer's identity. It contains no private key material.
- **Burned address.** If a program has a wrong config (or a config was set by someone else), or someone sent lamports to a new program's address or its programdata address (the loader then cannot create the account), the address is unusable. Close it if it is still upgradeable, raise its salt in `scripts/program-salts.json` and cut a new release; that moves it and everything depending on it. A wrong LayerZero path on an upgradeable `layerzero_prover` can instead be corrected in place; see [Administration and finalization](#administration-and-finalization).
- **Interrupted program upload.** Preserve its recorded buffer public address and inspect account existence and authority. Any rent-recovery write needs an explicitly authorized, scoped recipe; see [buffer recovery](skills/routes-svm-deploy/references/recovery.md#buffers-keys-and-records). Do not close unrelated buffers.
- **Abandoned deployment.** Run `Close` for its upgradeable programs; see [Closing](#closing).

#### Limits

| Limit | Value |
|---|---|
| LayerZero peers | at most 32 (`MAX_PEERS`); `init` carries them all in one v1 transaction |
| DVNs per ULN config | at most 16 required and 16 optional (ULN302's `DVN_MAX_LEN`, checked at plan). Every `init` and `set_path_config` also fits the 4096-byte v1 transaction limit (the largest, `set_path_config` with 16 + 16 DVNs on both ULN configs, is 2788 bytes); the plan rejects any over it. Every `apply` transaction sets a 1.4M compute-unit limit and its priority fee in its config: v1 budgets no compute units unless the limit is set, and `set_path_config` used up to about 261k against devnet's ULN302 |
| DVN lists | strictly ascending by public key |

#### Manual fallback

Prefer the shared workflows and their plan/hash/approval gates. If a workflow cannot run, use the [deployment skill's recovery procedure](skills/routes-svm-deploy/references/recovery.md) to reconcile what already landed and identify the exact remaining action. A red verification status check is not permission to redeploy.

Direct writes require a separately reviewed, explicitly authorized recovery recipe preserving selection, policy, cluster, authority, canonical IDL upload/readback, bytecode verification and scoped key/buffer cleanup. Keep programs upgradeable for testing; finalization belongs to the separately authorized Finalize workflow after its readiness checks. There is no generic automatic rollback or manual finalize-and-delete-keys shortcut.

The localnet-only test programs (`dummy-ism`, `mock-polymer-prover`, `mock-layerzero-endpoint`, `malicious-prover`, `malicious-proof-closer`) are excluded — they're test-only and never shipped.

### Versioning

Driven by [semantic-release](https://semantic-release.gitbook.io/) reading conventional-commit history since the last tag:

| Commit type                        | Bump  |
| ---------------------------------- | ----- |
| `feat:` / `feat(scope):`           | minor |
| `fix:` / `fix(scope):`             | patch |
| `feat!:` or `BREAKING CHANGE:`     | major |
| `chore:` / `docs:` / `refactor:` … | none  |

A dry run reports when no release is due. A real dispatch without a releasable commit fails without publishing anything.

Cargo.toml `version` fields are never bumped; the canonical version is the git tag. The release writes it into each IDL's `metadata.version` after building.

### First release

semantic-release defaults to `1.0.0` for the first release when no prior version tag exists. To start in `0.x` land instead, push an initial tag before triggering the workflow:

```bash
git tag v0.1.0
git push origin v0.1.0
```

Subsequent releases bump from that tag based on commits.

## Contributing

### Code Standards

1. **Formatting**: Use `cargo +nightly fmt`
2. **Import Sorting**: Use `cargo sort --workspace`
3. **Linting**: Pass `cargo clippy` without warnings
4. **Testing**: All tests must pass
5. **Documentation**: Document public APIs and complex logic

### Pull Request Checklist

- [ ] Code formatted (`cargo +nightly fmt`)
- [ ] Imports sorted (`cargo sort --workspace`)
- [ ] Clippy warnings resolved (`cargo clippy --all-targets`)
- [ ] All tests passing (`anchor test`)
- [ ] Golden files updated if needed (`GOLDIE_UPDATE=1 cargo test`)
- [ ] Documentation updated for API changes

### Adding New Tests

Follow existing patterns in `integration-tests/tests/`:

1. Create test files with descriptive names
2. Use `common::Context` for test setup
3. Test both success and failure cases
4. Follow error validation patterns with appropriate error checking functions

### Feature Development

1. **Programs**: Add new instructions in respective `instructions/` directories
2. **Cross-Program Calls**: Use CPI patterns established in existing code
3. **Testing**: Add comprehensive integration tests for new features
4. **Documentation**: Update README and inline documentation

---

## Support

For questions or issues:
1. Check existing GitHub issues
2. Review test files for usage examples
3. Examine the workspace CLAUDE.md for detailed technical context

This project implements a production-ready cross-chain intent protocol with comprehensive testing and development tooling. The modular architecture allows for easy extension and customization while maintaining security and efficiency.
