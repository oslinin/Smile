// H1: mirror every decision-log line to a Hedera Consensus Service topic, as a
// public, ordered, timestamped audit trail. Posting is queued and serial (HCS
// order = log order) and never blocks or throws into the agent: a Hedera
// outage only counts failures.

/** A log sink: `sink(rec, line)` queues `line` for `submit`; `sink.flush()` waits for the queue. */
export function hcsSink(submit, { onError = () => {} } = {}) {
  let tail = Promise.resolve();
  const stats = { posted: 0, failed: 0 };
  const sink = (_rec, line) => {
    tail = tail.then(() => submit(line)).then(
      () => { stats.posted++; },
      (err) => { stats.failed++; onError(err); },
    );
  };
  sink.flush = () => tail;
  sink.stats = stats;
  return sink;
}

/** Hedera SDK client for an ECDSA (EVM) key; the account id is looked up on the mirror node. */
export async function hederaClient({ privateKey, network = "testnet", accountId }) {
  const sdk = await import("@hashgraph/sdk");
  const key = sdk.PrivateKey.fromStringECDSA(privateKey.replace(/^0x/, ""));
  if (!accountId) {
    const evm = `0x${key.publicKey.toEvmAddress()}`;
    const r = await fetch(`${mirrorUrl(network)}/api/v1/accounts/${evm}`);
    if (!r.ok) throw new Error(`no Hedera ${network} account for ${evm} (fund it first)`);
    accountId = (await r.json()).account;
  }
  const client = (network === "mainnet" ? sdk.Client.forMainnet() : sdk.Client.forTestnet()).setOperator(accountId, key);
  return { sdk, client, accountId, key };
}

export const mirrorUrl = (network) => `https://${network === "mainnet" ? "mainnet-public" : "testnet"}.mirrornode.hedera.com`;
export const hashscanTopic = (network, topicId) => `https://hashscan.io/${network}/topic/${topicId}`;

/** Create a topic only `key` can post to; returns its id ("0.0.x"). */
export async function createTopic({ sdk, client, key }, memo) {
  const tx = await new sdk.TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(key.publicKey).execute(client);
  return (await tx.getReceipt(client)).topicId.toString();
}

/** `submit(line)` for {@link hcsSink}: posts one message (the SDK chunks anything over 1 KB). */
export function topicSubmitter({ sdk, client }, topicId) {
  return async (line) => {
    const tx = await new sdk.TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(line).execute(client);
    return (await tx.getReceipt(client)).topicSequenceNumber;
  };
}
