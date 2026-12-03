//! The eco-routes EVM/Tron release a mainnet deploy trusts. Its manifest pins the SVM release
//! its constructors trust and lists, for each bridge prover, the peer rows that prover's `init`
//! must write: the rows the EVM release workflow itself compared with the chain before
//! publishing. The deploy takes its peers from those rows instead of from operator inputs.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::{fs, io};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use solana_sdk::pubkey::Pubkey;

use crate::inputs::EvmAddress;
use crate::plan::{AGGREGATOR_PROVER, CCTP_PROVER, HYPER_PROVER, LAYERZERO_PROVER};

pub const MANIFEST: &str = "release-manifest.json";
pub const CHECKSUMS: &str = "SHA256SUMS";
/// The EVM release's copy of the pinned SVM release's `program-ids.json`.
pub const SVM_PROGRAM_IDS: &str = "svm-program-ids.json";
const SVM_REPOSITORY: &str = "eco/eco-routes-svm";
/// Programs whose `init` writes EVM/Tron peers, and the aggregator, whose members they are.
pub const EVM_PEERED_PROGRAMS: [&str; 4] = [
    HYPER_PROVER,
    LAYERZERO_PROVER,
    CCTP_PROVER,
    AGGREGATOR_PROVER,
];

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("cannot read EVM release file {path}: {source}")]
    Read { path: PathBuf, source: io::Error },
    #[error("EVM release file {path} is not valid: {source}")]
    Json {
        path: PathBuf,
        source: serde_json::Error,
    },
    #[error("EVM release file {file} is missing from {CHECKSUMS}, listed more than once, or does not match it")]
    Checksum { file: &'static str },
    #[error("the EVM release manifest is for v{actual}, not v{expected}")]
    Version { expected: String, actual: String },
    #[error("EVM release v{evm} pins no SVM release")]
    NoSvmPin { evm: String },
    #[error("EVM release v{evm} pins SVM peers from {actual}, not {SVM_REPOSITORY}")]
    Repository { evm: String, actual: String },
    #[error("EVM release v{evm} pins SVM v{pinned}, not v{deploying}; deploy the SVM release it pins, or cut an EVM release that pins this one")]
    SvmVersion {
        evm: String,
        pinned: String,
        deploying: String,
    },
    #[error(
        "EVM release v{evm} pins program-ids.json sha256 {pinned}, but {file} hashes to {actual}"
    )]
    ProgramIds {
        evm: String,
        file: String,
        pinned: String,
        actual: String,
    },
    #[error("EVM release v{evm} lists peers for {name}, which this SVM release does not have")]
    UnknownProgram { evm: String, name: String },
    #[error(
        "EVM release v{evm} lists {name} peers for account {actual}, not its config {expected}"
    )]
    ConfigAccount {
        evm: String,
        name: String,
        expected: Pubkey,
        actual: String,
    },
    #[error("EVM release v{evm} lists a {name} peer row {row:?} that is not {reason}")]
    Row {
        evm: String,
        name: &'static str,
        row: String,
        reason: &'static str,
    },
    #[error("EVM release v{evm} lists no peers for {program}")]
    NoPeers { evm: String, program: &'static str },
    #[error("EVM release v{evm} lists the readiness of {name} more than once")]
    DuplicateReadiness { evm: String, name: String },
    #[error("EVM release v{evm} lists LayerZero EID {eid} more than once")]
    DuplicateEid { evm: String, eid: u32 },
    #[error("invalid layerzero_paths JSON: {reason}")]
    InvalidPaths { reason: String },
    #[error("layerzero_paths is set but layerzero_prover is not selected; leave it empty")]
    UnselectedPaths,
    #[error("layerzero_paths must name exactly the EIDs of EVM release v{evm}: missing [{missing}], unexpected [{unexpected}]")]
    PathEids {
        evm: String,
        missing: String,
        unexpected: String,
    },
}

/// What the plan records of the EVM release, so approving the plan approves this release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvmRelease {
    pub version: String,
    pub manifest_sha256: String,
}

/// One LayerZero peer row: `Store.peers` holds `{eid, address, chain_id}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayerZeroRow {
    pub eid: u32,
    pub address: EvmAddress,
    pub chain_id: u64,
}

/// One CCTP peer row: `Config.peers` holds `{domain, chain_id, sender}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CctpRow {
    pub domain: u32,
    pub chain_id: u64,
    pub sender: EvmAddress,
}

/// The peers the EVM release fixes, in the manifest's (sorted) row order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Peers {
    pub hyper_senders: Vec<EvmAddress>,
    pub layerzero: Vec<LayerZeroRow>,
    pub cctp: Vec<CctpRow>,
}

/// The fields of `release-manifest.json` the deploy reads.
#[derive(Deserialize)]
struct Manifest {
    version: String,
    svm: Option<SvmPin>,
    assets: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SvmPin {
    repository: String,
    version: String,
    program_ids_sha256: String,
    readiness: Vec<ReadinessCheck>,
}

#[derive(Deserialize)]
struct ReadinessCheck {
    name: String,
    key: String,
    expected: Vec<String>,
}

/// The `program-ids.json` field the config accounts derive from.
#[derive(Deserialize)]
struct ProgramId {
    address: String,
}

/// Reads the EVM release in `directory` (`release-manifest.json`, `SHA256SUMS` and
/// `svm-program-ids.json`) and returns its peers once it is the release `evm_version`, its files
/// match its checksums, and it pins exactly this SVM release (`svm_version` and the bytes of its
/// `program-ids.json`). Each prover's rows must be for that prover's config account.
pub fn load(
    directory: &Path,
    evm_version: &str,
    svm_version: &str,
    svm_program_ids: &[u8],
) -> Result<(EvmRelease, Peers), Error> {
    let read = |file: &str| {
        let path = directory.join(file);
        fs::read(&path).map_err(|source| Error::Read { path, source })
    };
    let manifest_bytes = read(MANIFEST)?;
    let pinned_ids = read(SVM_PROGRAM_IDS)?;
    let checksums = String::from_utf8_lossy(&read(CHECKSUMS)?).into_owned();
    let listed = |file: &'static str, bytes: &[u8]| {
        let hash = sha256_hex(bytes);
        let entries = checksums
            .lines()
            .filter_map(|line| line.split_once("  "))
            .filter(|(_, name)| *name == file)
            .collect::<Vec<_>>();
        match entries.as_slice() {
            [(listed, _)] if *listed == hash => Ok(()),
            _ => Err(Error::Checksum { file }),
        }
    };
    listed(MANIFEST, &manifest_bytes)?;
    listed(SVM_PROGRAM_IDS, &pinned_ids)?;
    let manifest: Manifest =
        serde_json::from_slice(&manifest_bytes).map_err(|source| Error::Json {
            path: directory.join(MANIFEST),
            source,
        })?;
    if manifest.assets.get(SVM_PROGRAM_IDS) != Some(&sha256_hex(&pinned_ids)) {
        return Err(Error::Checksum {
            file: SVM_PROGRAM_IDS,
        });
    }
    let evm = manifest.version;
    if evm != evm_version {
        return Err(Error::Version {
            expected: evm_version.into(),
            actual: evm,
        });
    }
    let pin = manifest
        .svm
        .ok_or_else(|| Error::NoSvmPin { evm: evm.clone() })?;
    if pin.repository != SVM_REPOSITORY {
        return Err(Error::Repository {
            evm,
            actual: pin.repository,
        });
    }
    if pin.version != svm_version {
        return Err(Error::SvmVersion {
            evm,
            pinned: pin.version,
            deploying: svm_version.into(),
        });
    }
    for (file, bytes) in [
        ("program-ids.json", svm_program_ids),
        (SVM_PROGRAM_IDS, pinned_ids.as_slice()),
    ] {
        let actual = sha256_hex(bytes);
        if actual != pin.program_ids_sha256 {
            return Err(Error::ProgramIds {
                evm,
                file: file.into(),
                pinned: pin.program_ids_sha256,
                actual,
            });
        }
    }
    let programs: BTreeMap<String, ProgramId> =
        serde_json::from_slice(svm_program_ids).map_err(|source| Error::Json {
            path: "program-ids.json".into(),
            source,
        })?;
    let peers = peers(&evm, pin.readiness, &programs)?;

    Ok((
        EvmRelease {
            version: evm,
            manifest_sha256: sha256_hex(&manifest_bytes),
        },
        peers,
    ))
}

fn peers(
    evm: &str,
    readiness: Vec<ReadinessCheck>,
    programs: &BTreeMap<String, ProgramId>,
) -> Result<Peers, Error> {
    let mut peers = Peers::default();
    let mut names = BTreeSet::new();
    for ReadinessCheck {
        name,
        key,
        expected,
    } in readiness
    {
        if !names.insert(name.clone()) {
            return Err(Error::DuplicateReadiness {
                evm: evm.into(),
                name,
            });
        }
        let (program, seed, width): (&'static str, &[u8], usize) = match name.as_str() {
            HYPER_PROVER => (HYPER_PROVER, hyper_prover::state::CONFIG_SEED, 32),
            LAYERZERO_PROVER => (LAYERZERO_PROVER, layerzero_prover::state::STORE_SEED, 44),
            CCTP_PROVER => (CCTP_PROVER, cctp_prover::state::CONFIG_SEED, 44),
            _ => {
                return Err(Error::UnknownProgram {
                    evm: evm.into(),
                    name,
                })
            }
        };
        let config = programs
            .get(program)
            .and_then(|program| program.address.parse::<Pubkey>().ok())
            .map(|address| Pubkey::find_program_address(&[seed], &address).0)
            .ok_or_else(|| Error::UnknownProgram {
                evm: evm.into(),
                name: name.clone(),
            })?;
        if key != config.to_string() {
            return Err(Error::ConfigAccount {
                evm: evm.into(),
                name,
                expected: config,
                actual: key,
            });
        }
        for row in expected {
            let invalid = |reason| Error::Row {
                evm: evm.into(),
                name: program,
                row: row.clone(),
                reason,
            };
            let bytes = hex::decode(&row)
                .ok()
                .filter(|bytes| bytes.len() == width)
                .ok_or_else(|| invalid("hex of the account's row width"))?;
            let address = |offset: usize| {
                EvmAddress::from_padded(&bytes[offset..offset + 32])
                    .ok_or_else(|| invalid("an EVM address left-padded to 32 bytes"))
            };
            let u32_at = |offset: usize| {
                u32::from_le_bytes(bytes[offset..offset + 4].try_into().expect("4 bytes"))
            };
            let u64_at = |offset: usize| {
                u64::from_le_bytes(bytes[offset..offset + 8].try_into().expect("8 bytes"))
            };
            match program {
                HYPER_PROVER => peers.hyper_senders.push(address(0)?),
                LAYERZERO_PROVER => {
                    let eid = u32_at(0);
                    if peers.layerzero.iter().any(|peer| peer.eid == eid) {
                        return Err(Error::DuplicateEid {
                            evm: evm.into(),
                            eid,
                        });
                    }
                    peers.layerzero.push(LayerZeroRow {
                        eid,
                        address: address(4)?,
                        chain_id: u64_at(36),
                    })
                }
                _ => peers.cctp.push(CctpRow {
                    domain: u32_at(0),
                    chain_id: u64_at(4),
                    sender: address(12)?,
                }),
            }
        }
    }

    Ok(peers)
}

/// The raw `hyper_senders`, `layerzero` and `cctp` inputs, in that order.
pub type RawPeers = (String, String, String);

impl Peers {
    /// The peers as the plan's raw `hyper_senders`, `layerzero` and `cctp` inputs, so the plan
    /// file and `apply` keep their format. `layerzero_paths` maps each EID to its path
    /// (`{"<eid>": {"send_uln", "receive_uln", "executor"}}`); a selected prover with no rows,
    /// LayerZero paths for other EIDs than the release's, and paths without `layerzero_prover`
    /// selected are refused.
    pub fn raw(
        &self,
        evm: &str,
        layerzero_paths: &str,
        selected: &BTreeSet<String>,
    ) -> Result<RawPeers, Error> {
        let required = |program, empty: bool| match selected.contains(program) && empty {
            true => Err(Error::NoPeers {
                evm: evm.into(),
                program,
            }),
            false => Ok(()),
        };
        required(HYPER_PROVER, self.hyper_senders.is_empty())?;
        required(LAYERZERO_PROVER, self.layerzero.is_empty())?;
        required(CCTP_PROVER, self.cctp.is_empty())?;

        let hyper_senders = self
            .hyper_senders
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(",");
        let layerzero = match (selected.contains(LAYERZERO_PROVER), layerzero_paths) {
            (true, _) => self.layerzero_raw(evm, layerzero_paths)?,
            (false, "") => String::new(),
            (false, _) => return Err(Error::UnselectedPaths),
        };
        let cctp = json!({
            "peers": self.cctp.iter().map(|peer| json!({
                "domain": peer.domain,
                "chain_id": peer.chain_id,
                "sender": peer.sender.to_string(),
            })).collect::<Vec<_>>()
        })
        .to_string();

        Ok((hyper_senders, layerzero, cctp))
    }

    fn layerzero_raw(&self, evm: &str, layerzero_paths: &str) -> Result<String, Error> {
        let paths: BTreeMap<u32, Value> =
            serde_json::from_str(layerzero_paths).map_err(|error| Error::InvalidPaths {
                reason: error.to_string(),
            })?;
        let eids: BTreeSet<u32> = self.layerzero.iter().map(|peer| peer.eid).collect();
        let named: BTreeSet<u32> = paths.keys().copied().collect();
        if eids != named {
            let list = |eids: Vec<&u32>| {
                eids.into_iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(", ")
            };
            return Err(Error::PathEids {
                evm: evm.into(),
                missing: list(eids.difference(&named).collect()),
                unexpected: list(named.difference(&eids).collect()),
            });
        }
        let peers = self
            .layerzero
            .iter()
            .map(|peer| {
                json!({
                    "eid": peer.eid,
                    "address": peer.address.to_string(),
                    "chain_id": peer.chain_id,
                    "path": paths[&peer.eid],
                })
            })
            .collect::<Vec<_>>();

        Ok(json!({ "peers": peers }).to_string())
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(solana_sha256_hasher::hash(bytes).to_bytes())
}

#[cfg(test)]
mod tests {
    use tempfile::TempDir;

    use super::*;
    use crate::inputs::{Inputs, RawInputs};
    use crate::plan::PROGRAMS_WITH_INIT;
    use crate::testing::{release_address, row, write_evm_release, DVN, EXECUTOR, SENDER};

    const TRON: &str = "0x2222222222222222222222222222222222222222";
    const EVM: &str = "1.4.0";
    const SVM: &str = "3.5.0";

    fn program_ids() -> Vec<u8> {
        let ids = [HYPER_PROVER, LAYERZERO_PROVER, CCTP_PROVER].map(|name| {
            let address = json!({"address": release_address(name).to_string()});
            (name.to_owned(), address)
        });

        serde_json::to_vec(&ids.into_iter().collect::<serde_json::Map<_, _>>()).unwrap()
    }

    fn padded(address: &str) -> eco_svm_std::Bytes32 {
        (&address.parse::<EvmAddress>().unwrap()).into()
    }

    /// Base and Tron, as the EVM release's readiness check lists them: rows hex-sorted, so Tron
    /// (`0x22…`) before Base and EID 30420 (`d4760000`) before 30184 (`e8750000`).
    fn readiness() -> Vec<(&'static str, Vec<String>)> {
        let lz = |eid, address, chain_id| {
            row(&layerzero_prover::state::Peer {
                eid,
                address: padded(address),
                chain_id,
            })
        };
        let rows = vec![
            (HYPER_PROVER, vec![row(&padded(TRON)), row(&padded(SENDER))]),
            (
                LAYERZERO_PROVER,
                vec![lz(30420, TRON, 728126428), lz(30184, SENDER, 8453)],
            ),
            (
                CCTP_PROVER,
                vec![row(&cctp_prover::state::Peer {
                    domain: 6,
                    chain_id: 8453,
                    sender: padded(SENDER),
                })],
            ),
        ];
        assert!(rows.iter().all(|(_, rows)| rows.is_sorted()));

        rows
    }

    fn path() -> Value {
        let uln = json!({
            "confirmations": 15, "required_dvn_count": 1, "optional_dvn_count": 255,
            "optional_dvn_threshold": 0, "required_dvns": [DVN], "optional_dvns": [],
        });
        json!({"send_uln": uln, "receive_uln": uln,
               "executor": {"max_message_size": 10000, "executor": EXECUTOR}})
    }

    fn paths(eids: &[u32]) -> String {
        json!(eids
            .iter()
            .map(|eid| (eid.to_string(), path()))
            .collect::<serde_json::Map<_, _>>())
        .to_string()
    }

    fn release() -> TempDir {
        let directory = TempDir::new().unwrap();
        write_evm_release(directory.path(), EVM, SVM, &program_ids(), &readiness());

        directory
    }

    fn all() -> BTreeSet<String> {
        PROGRAMS_WITH_INIT.into_iter().map(Into::into).collect()
    }

    /// Rewrites the manifest and its checksum, as a publisher of the EVM release could.
    fn rewrite_manifest(directory: &Path, change: impl FnOnce(&mut Value)) {
        let mut manifest: Value =
            serde_json::from_slice(&fs::read(directory.join(MANIFEST)).unwrap()).unwrap();
        change(&mut manifest);
        let bytes = manifest.to_string();
        let ids = fs::read(directory.join(SVM_PROGRAM_IDS)).unwrap();
        fs::write(directory.join(MANIFEST), &bytes).unwrap();
        fs::write(
            directory.join(CHECKSUMS),
            format!(
                "{}  {MANIFEST}\n{}  {SVM_PROGRAM_IDS}\n",
                sha256_hex(bytes.as_bytes()),
                sha256_hex(&ids)
            ),
        )
        .unwrap();
    }

    fn load_from(directory: &Path) -> Result<(EvmRelease, Peers), Error> {
        load(directory, EVM, SVM, &program_ids())
    }

    #[test]
    fn peers_are_the_release_rows_and_parse_as_the_former_inputs_did() {
        let directory = release();
        let (release, peers) = load_from(directory.path()).unwrap();
        let (hyper_senders, layerzero, cctp) =
            peers.raw(EVM, &paths(&[30420, 30184]), &all()).unwrap();
        let raw = |hyper_senders, layerzero, cctp| RawInputs {
            hyper_senders,
            polymer_emitters: SENDER.into(),
            layerzero,
            cctp,
            hyper_reserve_lamports: "0".into(),
            layerzero_reserve_lamports: "0".into(),
            compute_unit_price: "0".into(),
            evm_release: None,
        };
        let path = path();
        // What an operator used to type for these peers, in the release's row order.
        let typed = raw(
            format!("{TRON},{SENDER}"),
            json!({"peers": [
                {"eid": 30420, "address": TRON, "chain_id": 728126428, "path": path},
                {"eid": 30184, "address": SENDER, "chain_id": 8453, "path": path},
            ]})
            .to_string(),
            json!({"peers": [{"domain": 6, "chain_id": 8453, "sender": SENDER}]}).to_string(),
        );

        assert_eq!(release.version, EVM);
        assert_eq!(
            release.manifest_sha256,
            sha256_hex(&fs::read(directory.path().join(MANIFEST)).unwrap())
        );
        assert_eq!(
            format!(
                "{:?}",
                Inputs::parse(raw(hyper_senders, layerzero, cctp)).unwrap()
            ),
            format!("{:?}", Inputs::parse(typed).unwrap())
        );
    }

    #[test]
    fn derived_peers_write_exactly_the_rows_the_evm_release_checked() {
        let (_, peers) = load_from(release().path()).unwrap();
        let (hyper_senders, layerzero, cctp) =
            peers.raw(EVM, &paths(&[30184, 30420]), &all()).unwrap();
        let inputs = Inputs::parse(RawInputs {
            hyper_senders,
            polymer_emitters: SENDER.into(),
            layerzero,
            cctp,
            hyper_reserve_lamports: "0".into(),
            layerzero_reserve_lamports: "0".into(),
            compute_unit_price: "0".into(),
            evm_release: None,
        })
        .unwrap();
        let rows = |values: Vec<String>| {
            let mut values = values;
            values.sort();
            values
        };
        let [hyper, layerzero, cctp] = readiness().try_into().unwrap();

        assert_eq!(
            rows(
                inputs
                    .hyper_senders
                    .iter()
                    .map(|address| row(&eco_svm_std::Bytes32::from(address)))
                    .collect()
            ),
            rows(hyper.1)
        );
        assert_eq!(
            rows(
                inputs
                    .layerzero_peers
                    .iter()
                    .map(|peer| row(&layerzero_prover::state::Peer::from(peer)))
                    .collect()
            ),
            rows(layerzero.1)
        );
        assert_eq!(
            rows(inputs.cctp_peers.iter().map(row).collect()),
            rows(cctp.1)
        );
    }

    #[test]
    fn the_pin_must_be_this_svm_release() {
        let directory = release();

        assert!(matches!(
            load(directory.path(), EVM, "3.4.0", &program_ids()),
            Err(Error::SvmVersion { pinned, deploying, .. }) if pinned == SVM && deploying == "3.4.0"
        ));
        // Same IDs, other bytes: the pin is the published file, byte for byte.
        let mut reformatted = program_ids();
        reformatted.push(b'\n');
        assert!(matches!(
            load(directory.path(), EVM, SVM, &reformatted),
            Err(Error::ProgramIds { file, .. }) if file == "program-ids.json"
        ));
    }

    #[test]
    fn an_unreadable_or_unpinned_release_is_refused() {
        let missing = TempDir::new().unwrap();
        assert!(matches!(load_from(missing.path()), Err(Error::Read { .. })));

        let directory = release();
        assert!(matches!(
            load(directory.path(), "1.4.1", SVM, &program_ids()),
            Err(Error::Version { actual, .. }) if actual == EVM
        ));

        let tampered = release();
        fs::write(
            tampered.path().join(MANIFEST),
            fs::read_to_string(tampered.path().join(MANIFEST))
                .unwrap()
                .replace(SVM, "3.4.0"),
        )
        .unwrap();
        assert!(matches!(
            load_from(tampered.path()),
            Err(Error::Checksum { file: MANIFEST })
        ));

        let unpinned = release();
        rewrite_manifest(unpinned.path(), |manifest| {
            manifest.as_object_mut().unwrap().remove("svm");
        });
        assert!(matches!(
            load_from(unpinned.path()),
            Err(Error::NoSvmPin { .. })
        ));
    }

    #[test]
    fn rows_for_another_account_or_not_an_evm_address_are_refused() {
        let directory = release();
        rewrite_manifest(directory.path(), |manifest| {
            manifest["svm"]["readiness"][0]["key"] = json!(Pubkey::new_unique().to_string());
        });
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::ConfigAccount { name, .. }) if name == HYPER_PROVER
        ));

        let directory = release();
        rewrite_manifest(directory.path(), |manifest| {
            manifest["svm"]["readiness"][0]["expected"] = json!(["ff".repeat(32)]);
        });
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::Row {
                name: HYPER_PROVER,
                ..
            })
        ));
    }

    #[test]
    fn paths_must_name_exactly_the_release_eids_and_selected_provers_need_rows() {
        let (_, peers) = load_from(release().path()).unwrap();

        assert!(matches!(
            peers.raw(EVM, &paths(&[30184]), &all()),
            Err(Error::PathEids { missing, unexpected, .. })
                if missing == "30420" && unexpected.is_empty()
        ));
        assert!(matches!(
            peers.raw(EVM, &paths(&[30184, 30420, 30101]), &all()),
            Err(Error::PathEids { missing, unexpected, .. })
                if missing.is_empty() && unexpected == "30101"
        ));
        // LayerZero not selected: no paths needed, and paths given anyway are refused.
        let hyper_only = [HYPER_PROVER.to_owned()].into();
        assert!(peers.raw(EVM, "", &hyper_only).is_ok());
        assert!(matches!(
            peers.raw(EVM, &paths(&[30184, 30420]), &hyper_only),
            Err(Error::UnselectedPaths)
        ));
        assert!(matches!(
            peers.raw(EVM, "{", &all()),
            Err(Error::InvalidPaths { .. })
        ));

        let without_cctp = Peers {
            cctp: vec![],
            ..peers.clone()
        };
        assert!(matches!(
            without_cctp.raw(EVM, &paths(&[30184, 30420]), &all()),
            Err(Error::NoPeers {
                program: CCTP_PROVER,
                ..
            })
        ));
        [
            (
                HYPER_PROVER,
                Peers {
                    hyper_senders: vec![],
                    ..peers.clone()
                },
            ),
            (
                LAYERZERO_PROVER,
                Peers {
                    layerzero: vec![],
                    ..peers.clone()
                },
            ),
        ]
        .into_iter()
        .for_each(|(empty, peers)| {
            assert!(matches!(
                peers.raw(EVM, &paths(&[30184, 30420]), &all()),
                Err(Error::NoPeers { program, .. }) if program == empty
            ));
        });
    }

    /// Overwrites `SHA256SUMS` with `lines`.
    fn checksums(directory: &Path, lines: &[String]) {
        fs::write(directory.join(CHECKSUMS), lines.join("\n") + "\n").unwrap();
    }

    fn checksum_line(directory: &Path, file: &str) -> String {
        format!(
            "{}  {file}",
            sha256_hex(&fs::read(directory.join(file)).unwrap())
        )
    }

    #[test]
    fn every_consumed_file_is_listed_once_with_its_hash() {
        let directory = release();
        let manifest = checksum_line(directory.path(), MANIFEST);
        let ids = checksum_line(directory.path(), SVM_PROGRAM_IDS);
        let stale = format!("{}  {SVM_PROGRAM_IDS}", "00".repeat(32));

        checksums(directory.path(), std::slice::from_ref(&manifest));
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::Checksum {
                file: SVM_PROGRAM_IDS
            })
        ));
        // A second, matching entry beside a stale one does not vouch for the file.
        checksums(directory.path(), &[manifest.clone(), stale, ids.clone()]);
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::Checksum {
                file: SVM_PROGRAM_IDS
            })
        ));
        checksums(
            directory.path(),
            &[manifest.clone(), manifest.clone(), ids.clone()],
        );
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::Checksum { file: MANIFEST })
        ));

        // svm-program-ids.json replaced along with its SHA256SUMS line: the manifest still
        // names the original.
        let directory = release();
        fs::write(directory.path().join(SVM_PROGRAM_IDS), b"{}").unwrap();
        checksums(
            directory.path(),
            &[manifest, checksum_line(directory.path(), SVM_PROGRAM_IDS)],
        );
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::Checksum {
                file: SVM_PROGRAM_IDS
            })
        ));
    }

    #[test]
    fn the_pin_must_name_this_repository_and_both_program_ids_files() {
        let directory = release();
        rewrite_manifest(directory.path(), |manifest| {
            manifest["svm"]["repository"] = json!("someone/fork");
        });
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::Repository { actual, .. }) if actual == "someone/fork"
        ));

        // The archived copy differs from the pinned hash, consistently with its checksums.
        let directory = release();
        let archived = [program_ids(), b"\n".to_vec()].concat();
        fs::write(directory.path().join(SVM_PROGRAM_IDS), &archived).unwrap();
        rewrite_manifest(directory.path(), |manifest| {
            manifest["assets"][SVM_PROGRAM_IDS] = json!(sha256_hex(&archived));
        });
        assert!(matches!(
            load_from(directory.path()),
            Err(Error::ProgramIds { file, .. }) if file == SVM_PROGRAM_IDS
        ));
    }

    #[test]
    fn malformed_or_repeated_readiness_is_refused() {
        let reject = |change: &dyn Fn(&mut Value)| {
            let directory = release();
            rewrite_manifest(directory.path(), change);
            load_from(directory.path()).unwrap_err()
        };
        let lz_row = |eid: u32, padding: u8| {
            let mut bytes = eid.to_le_bytes().to_vec();
            bytes.extend([padding; 12]);
            bytes.extend([0x11; 20]);
            bytes.extend(1u64.to_le_bytes());
            hex::encode(bytes)
        };
        let cctp_row = |padding: u8| {
            let mut bytes = 6u32.to_le_bytes().to_vec();
            bytes.extend(8453u64.to_le_bytes());
            bytes.extend([padding; 12]);
            bytes.extend([0x11; 20]);
            hex::encode(bytes)
        };
        let row_error = |error: Error, program: &str| matches!(error, Error::Row { name, .. } if name == program);

        // Wrong width, not hex, and non-zero padding at each layout's address offset.
        assert!(row_error(
            reject(&|m| m["svm"]["readiness"][1]["expected"] = json!(["00".repeat(43)])),
            LAYERZERO_PROVER
        ));
        assert!(row_error(
            reject(&|m| m["svm"]["readiness"][0]["expected"] = json!(["zz".repeat(32)])),
            HYPER_PROVER
        ));
        assert!(row_error(
            reject(&|m| m["svm"]["readiness"][1]["expected"] = json!([lz_row(30184, 1)])),
            LAYERZERO_PROVER
        ));
        assert!(row_error(
            reject(&|m| m["svm"]["readiness"][2]["expected"] = json!([cctp_row(1)])),
            CCTP_PROVER
        ));
        assert!(matches!(
            reject(&|m| {
                m["svm"]["readiness"][1]["expected"] = json!([lz_row(30184, 0), lz_row(30184, 0)])
            }),
            Error::DuplicateEid { eid: 30184, .. }
        ));
        assert!(matches!(
            reject(&|m| {
                let hyper = m["svm"]["readiness"][0].clone();
                m["svm"]["readiness"].as_array_mut().unwrap().push(hyper);
            }),
            Error::DuplicateReadiness { name, .. } if name == HYPER_PROVER
        ));
        assert!(matches!(
            reject(&|m| m["svm"]["readiness"][0]["name"] = json!("ccip_prover")),
            Error::UnknownProgram { name, .. } if name == "ccip_prover"
        ));
    }
}
