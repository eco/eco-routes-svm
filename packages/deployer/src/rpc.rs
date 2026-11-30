use std::str::FromStr;
use std::thread;
use std::time::Duration;

use serde_json::json;
use solana_account_decoder_client_types::{UiAccount, UiAccountEncoding};
use solana_commitment_config::{CommitmentConfig, CommitmentLevel};
use solana_rpc_client::http_sender::HttpSender;
use solana_rpc_client::rpc_client::{RpcClient, RpcClientConfig};
use solana_rpc_client_api::client_error::{
    Error as ClientError, ErrorKind, Result as ClientResult,
};
use solana_rpc_client_api::config::{RpcAccountInfoConfig, RpcSendTransactionConfig};
use solana_rpc_client_api::custom_error::{
    JSON_RPC_SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED, JSON_RPC_SERVER_ERROR_NODE_UNHEALTHY,
};
use solana_rpc_client_api::request::{RpcError, RpcRequest};
use solana_rpc_client_api::response::Response;
use solana_sdk::account::Account;
use solana_sdk::hash::Hash;
use solana_sdk::instruction::Instruction;
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::{Keypair, Signature};
use solana_sdk::transaction::TransactionError;

use crate::chain::{self, Chain};
use crate::transaction;

/// The validator rebroadcasts a transaction until it lands or its blockhash expires (about 60
/// seconds); this many attempts cover a congested leader without flooding the endpoint.
const SEND_MAX_RETRIES: usize = 10;
/// A load-balanced endpoint can route a request to a node behind the one that answered the last:
/// it has not reached the last confirmed send yet, or not seen the latest blockhash. Such a
/// request is made again this many times, this long apart, while that node catches up.
const CATCH_UP_ATTEMPTS: u32 = 20;
const CATCH_UP_WAIT: Duration = Duration::from_millis(500);
/// What a node answers a read with while it is behind.
const BEHIND: [i64; 2] = [
    JSON_RPC_SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
    JSON_RPC_SERVER_ERROR_NODE_UNHEALTHY,
];
const SCHEMES: [&str; 4] = ["http://", "https://", "ws://", "wss://"];
const REDACTED_URL: &str = "<rpc-url>";

pub struct RpcChain {
    client: RpcClient,
    url: String,
    /// Micro-lamports per compute unit, paid as each transaction's priority fee.
    compute_unit_price: u64,
    /// The slot of the last transaction this chain confirmed. Every read asks for state at least
    /// that recent, so a lagging node cannot show the state from before it: the IDL upload
    /// would otherwise redo a step that already landed.
    min_context_slot: u64,
}

impl RpcChain {
    pub fn new(url: String) -> Self {
        let client = RpcClient::new_sender(HttpSender::new(url.clone()), Self::config());

        Self {
            client,
            url,
            compute_unit_price: 0,
            min_context_slot: 0,
        }
    }

    /// A node behind the one that took a transaction has no status for it and calls its blockhash
    /// invalid: the confirmation waits out that lag before it believes the transaction expired.
    fn config() -> RpcClientConfig {
        RpcClientConfig {
            commitment_config: CommitmentConfig::confirmed(),
            confirm_transaction_initial_timeout: Some(CATCH_UP_WAIT * CATCH_UP_ATTEMPTS),
        }
    }

    pub fn with_compute_unit_price(self, compute_unit_price: u64) -> Self {
        Self {
            compute_unit_price,
            ..self
        }
    }

    /// The RPC URL is a secret (it carries the API key): no error text may contain it.
    fn describe(&self, error: ClientError) -> String {
        let text = match *error.kind {
            ErrorKind::Reqwest(error) => format!("{:?}", error.without_url()),
            kind => format!("{kind:?}"),
        };

        redact_urls(&text.replace(&self.url, REDACTED_URL))
    }

    /// The slot `signature` landed in, once a node reports it; `None` if none does in time,
    /// which only leaves reads without the guard.
    fn landed_slot(&self, signature: &Signature) -> Option<u64> {
        (0..CATCH_UP_ATTEMPTS).find_map(|attempt| {
            if attempt > 0 {
                thread::sleep(CATCH_UP_WAIT);
            }
            self.client
                .get_signature_statuses(&[*signature])
                .ok()?
                .value
                .into_iter()
                .next()
                .flatten()
                .map(|status| status.slot)
        })
    }
}

fn behind(error: &ClientError) -> bool {
    matches!(
        &*error.kind,
        ErrorKind::RpcError(RpcError::RpcResponseError { code, .. }) if BEHIND.contains(code)
    )
}

/// A node rejects a transaction whose blockhash it has not seen at preflight, before sending it
/// on. Only that rejection counts: any later error can follow a transaction that reached the
/// cluster.
fn unknown_blockhash(error: &ClientError) -> bool {
    matches!(&*error.kind, ErrorKind::RpcError(_))
        && error.get_transaction_error() == Some(TransactionError::BlockhashNotFound)
}

/// Makes a request again while `lagging` says the node that answered it is behind.
fn catching_up<T>(
    lagging: fn(&ClientError) -> bool,
    mut request: impl FnMut() -> ClientResult<T>,
) -> ClientResult<T> {
    let mut attempt = 0;

    loop {
        match request() {
            Err(error) if lagging(&error) && attempt < CATCH_UP_ATTEMPTS => {
                attempt += 1;
                thread::sleep(CATCH_UP_WAIT);
            }
            result => return result,
        }
    }
}

fn to_account(account: UiAccount) -> Option<Account> {
    Some(Account {
        lamports: account.lamports,
        data: account.data.decode()?,
        owner: Pubkey::from_str(&account.owner).ok()?,
        executable: account.executable,
        rent_epoch: account.rent_epoch,
    })
}

/// Client libraries normalize the URL they echo, so the configured string alone is not enough:
/// every URL-shaped token goes.
fn redact_urls(text: &str) -> String {
    let start = SCHEMES.iter().filter_map(|scheme| text.find(scheme)).min();
    let Some(start) = start else {
        return text.to_owned();
    };
    let (before, url) = text.split_at(start);
    let end = url
        .find(|character: char| character.is_whitespace() || "()\\\"'<>".contains(character))
        .unwrap_or(url.len());

    format!("{before}{REDACTED_URL}{}", redact_urls(&url[end..]))
}

impl Chain for RpcChain {
    fn account(&self, address: &Pubkey) -> Result<Option<Account>, chain::Error> {
        let config = RpcAccountInfoConfig {
            encoding: Some(UiAccountEncoding::Base64),
            commitment: Some(self.client.commitment()),
            min_context_slot: Some(self.min_context_slot),
            data_slice: None,
        };
        let failed = |reason| chain::Error::AccountFetchFailed {
            address: *address,
            reason,
        };
        let params = json!([address.to_string(), config]);
        // Not `get_ui_account_with_config`: it folds the node's error into a message, which hides
        // that the node is only behind.
        let response: Response<Option<UiAccount>> = catching_up(behind, || {
            self.client.send(RpcRequest::GetAccountInfo, params.clone())
        })
        .map_err(|error| failed(self.describe(error)))?;

        response
            .value
            .map(|account| to_account(account).ok_or(()))
            .transpose()
            .map_err(|()| failed("undecodable base64 account".to_owned()))
    }

    fn send(
        &mut self,
        instructions: &[Instruction],
        signers: &[&Keypair],
    ) -> Result<Signature, chain::Error> {
        let send_failed = |error| chain::Error::SendFailed {
            reason: self.describe(error),
        };
        let blockhash =
            catching_up(behind, || self.client.get_latest_blockhash()).map_err(send_failed)?;
        let transaction =
            transaction::signed(instructions, signers, blockhash, self.compute_unit_price)
                .map_err(|error| chain::Error::SendFailed {
                    reason: error.to_string(),
                })?;
        let config = RpcSendTransactionConfig {
            preflight_commitment: Some(CommitmentLevel::Confirmed),
            max_retries: Some(SEND_MAX_RETRIES),
            ..RpcSendTransactionConfig::default()
        };

        // The same signed transaction every time: whatever an endpoint does with a rejected one, a
        // signature runs at most once.
        let signature = catching_up(unknown_blockhash, || {
            self.client
                .send_and_confirm_transaction_with_spinner_and_config(
                    &transaction,
                    CommitmentConfig::confirmed(),
                    config,
                )
        })
        .map_err(send_failed)?;
        if let Some(slot) = self.landed_slot(&signature) {
            self.min_context_slot = self.min_context_slot.max(slot);
        }

        Ok(signature)
    }

    /// Finalized, not confirmed: the lookup-table program takes a `recent_slot` only if it is in
    /// `SlotHashes`, and a confirmed slot can sit on a fork that never lands there.
    fn slot(&self) -> Result<u64, chain::Error> {
        catching_up(behind, || {
            self.client
                .get_slot_with_commitment(CommitmentConfig::finalized())
        })
        .map_err(|error| chain::Error::SlotFetchFailed {
            reason: self.describe(error),
        })
    }

    fn genesis_hash(&self) -> Result<Hash, chain::Error> {
        catching_up(behind, || self.client.get_genesis_hash()).map_err(|error| {
            chain::Error::GenesisHashFetchFailed {
                reason: self.describe(error),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::{Arc, Mutex};

    use serde_json::Value;
    use solana_rpc_client::mock_sender::{MockSender, MocksMap};
    use solana_rpc_client::rpc_sender::{RpcSender, RpcTransportStats};
    use solana_rpc_client_api::custom_error::JSON_RPC_SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE;
    use solana_rpc_client_api::request::RpcResponseErrorData;
    use solana_sdk::signer::Signer;

    use super::*;

    type Requests = Arc<Mutex<Vec<RpcRequest>>>;

    /// A node that fails each listed request once, in order, gives each scripted answer once, and
    /// otherwise answers like a healthy one. `RpcSender` is an `#[async_trait]`; its one method is
    /// written out here rather than taking that macro as a dependency.
    struct Flaky {
        failures: Mutex<VecDeque<(RpcRequest, ClientError)>>,
        requests: Requests,
        node: MockSender,
    }

    impl RpcSender for Flaky {
        fn send<'life0, 'async_trait>(
            &'life0 self,
            request: RpcRequest,
            params: Value,
        ) -> Pin<Box<dyn Future<Output = ClientResult<Value>> + Send + 'async_trait>>
        where
            'life0: 'async_trait,
            Self: 'async_trait,
        {
            self.requests.lock().unwrap().push(request);
            let mut failures = self.failures.lock().unwrap();
            let failure = match failures.front() {
                Some((failing, _)) if *failing == request => failures.pop_front(),
                _ => None,
            };
            drop(failures);

            Box::pin(async move {
                match failure {
                    Some((_, error)) => Err(error),
                    None => self.node.send(request, params).await,
                }
            })
        }

        fn get_transport_stats(&self) -> RpcTransportStats {
            RpcTransportStats::default()
        }

        fn url(&self) -> String {
            self.node.url()
        }
    }

    fn flaky(
        failures: impl IntoIterator<Item = (RpcRequest, ClientError)>,
        answers: impl IntoIterator<Item = (RpcRequest, Value)>,
    ) -> (RpcChain, Requests) {
        let requests = Requests::default();
        let sender = Flaky {
            failures: Mutex::new(failures.into_iter().collect()),
            requests: requests.clone(),
            node: MockSender::new_with_mocks_map("succeeds", MocksMap::from_iter(answers)),
        };
        let chain = RpcChain {
            client: RpcClient::new_sender(sender, RpcChain::config()),
            url: "succeeds".into(),
            compute_unit_price: 0,
            min_context_slot: 0,
        };

        (chain, requests)
    }

    fn rejected(code: i64, data: RpcResponseErrorData) -> ClientError {
        RpcError::RpcResponseError {
            code,
            message: "rejected".into(),
            data,
        }
        .into()
    }

    /// What `sendTransaction` answers when its simulation fails with `error`.
    fn preflight(error: &str) -> ClientError {
        let simulation = serde_json::from_value(json!({ "err": error, "logs": [] })).unwrap();

        rejected(
            JSON_RPC_SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
            RpcResponseErrorData::SendTransactionPreflightFailure(simulation),
        )
    }

    fn asked(requests: &Requests, request: RpcRequest) -> usize {
        let requests = requests.lock().unwrap();

        requests.iter().filter(|asked| **asked == request).count()
    }

    fn transfer(chain: &mut RpcChain) -> Result<Signature, chain::Error> {
        let deployer = Keypair::new();
        let transfer = solana_system_interface::instruction::transfer(
            &deployer.pubkey(),
            &Pubkey::new_unique(),
            1,
        );

        chain.send(&[transfer], &[&deployer])
    }

    #[test]
    fn a_read_waits_for_a_node_that_is_behind() {
        type Read = fn(&RpcChain) -> bool;
        let reads: [(RpcRequest, Read); 3] = [
            (RpcRequest::GetAccountInfo, |chain| {
                chain.account(&Pubkey::new_unique()).is_ok()
            }),
            (RpcRequest::GetSlot, |chain| chain.slot().is_ok()),
            (RpcRequest::GetGenesisHash, |chain| {
                chain.genesis_hash().is_ok()
            }),
        ];
        let behind = [
            JSON_RPC_SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
            JSON_RPC_SERVER_ERROR_NODE_UNHEALTHY,
        ];

        reads
            .into_iter()
            .zip(behind.into_iter().cycle())
            .for_each(|((request, read), code)| {
                let (chain, requests) =
                    flaky([(request, rejected(code, RpcResponseErrorData::Empty))], []);

                assert!(read(&chain), "{request:?} {code}");
                assert_eq!(asked(&requests, request), 2, "{request:?} {code}");
            });
    }

    #[test]
    fn a_transaction_rejected_for_an_unknown_blockhash_is_sent_again() {
        let (mut chain, requests) = flaky(
            [
                (
                    RpcRequest::GetLatestBlockhash,
                    rejected(
                        JSON_RPC_SERVER_ERROR_NODE_UNHEALTHY,
                        RpcResponseErrorData::Empty,
                    ),
                ),
                (RpcRequest::SendTransaction, preflight("BlockhashNotFound")),
            ],
            [],
        );

        transfer(&mut chain).unwrap();

        assert_eq!(asked(&requests, RpcRequest::SendTransaction), 2);
    }

    /// Anything else may have reached the cluster: sending again could fund a reserve twice.
    #[test]
    fn only_a_preflight_unknown_blockhash_sends_a_transaction_again() {
        [
            (RpcRequest::SendTransaction, preflight("AccountNotFound")),
            (
                RpcRequest::SendTransaction,
                rejected(
                    JSON_RPC_SERVER_ERROR_NODE_UNHEALTHY,
                    RpcResponseErrorData::Empty,
                ),
            ),
            (
                RpcRequest::GetSignatureStatuses,
                TransactionError::BlockhashNotFound.into(),
            ),
        ]
        .into_iter()
        .for_each(|(request, error)| {
            let reason = format!("{request:?} {error}");
            let (mut chain, requests) = flaky([(request, error)], []);

            assert!(transfer(&mut chain).is_err(), "{reason}");
            assert_eq!(asked(&requests, RpcRequest::SendTransaction), 1, "{reason}");
        });
    }

    /// A node behind the one that took the transaction has no status for it and calls its
    /// blockhash invalid.
    #[test]
    fn a_sent_transaction_outlasts_a_node_that_has_not_seen_it() {
        let answer = |value: Value| json!({ "context": { "slot": 1 }, "value": value });
        let (mut chain, requests) = flaky(
            [],
            [
                (RpcRequest::GetSignatureStatuses, answer(json!([null]))),
                (RpcRequest::IsBlockhashValid, answer(json!(false))),
            ],
        );

        transfer(&mut chain).unwrap();

        assert_eq!(asked(&requests, RpcRequest::SendTransaction), 1);
    }

    /// The second is normalized by the HTTP client (a `/` is added), so its errors echo a URL
    /// that differs from the configured string.
    const UNREACHABLE: [&str; 2] = [
        "http://127.0.0.1:1/?api-key=SECRET",
        "http://127.0.0.1:1?api-key=SECRET",
    ];

    #[test]
    fn errors_never_contain_the_rpc_url() {
        UNREACHABLE.into_iter().for_each(errors_omit);
    }

    fn errors_omit(url: &str) {
        let mut chain = RpcChain::new(url.into());
        let deployer = Keypair::new();
        let transfer = solana_system_interface::instruction::transfer(
            &deployer.pubkey(),
            &Pubkey::new_unique(),
            1,
        );

        let errors = [
            chain.account(&Pubkey::new_unique()).unwrap_err(),
            chain.slot().unwrap_err(),
            chain.genesis_hash().unwrap_err(),
            chain.send(&[transfer], &[&deployer]).unwrap_err(),
        ];

        errors.iter().for_each(|error| {
            let text = format!("{error} {error:?}");

            assert!(!text.contains("SECRET"), "{text}");
            assert!(!text.contains("api-key"), "{text}");
            assert!(text.len() > 40, "error lost its context: {text}");
        });
    }
}
