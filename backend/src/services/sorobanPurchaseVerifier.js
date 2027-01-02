const { rpc, scValToNative, xdr } = require('@stellar/stellar-sdk');

const RPC_URL = process.env.SOROBAN_RPC_URL || 'https://soroban-testnet.stellar.org';
const CONTRACT_ID = process.env.FRACTIONAL_CONTRACT_ID;

const server = new rpc.Server(RPC_URL);

async function verifyPurchaseTransaction(blockchainHash) {
  const tx = await server.getTransaction(blockchainHash);

  if (!tx || tx.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
    return { found: false, succeeded: false, matchesContract: false, events: [] };
  }

  if (tx.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    return { found: true, succeeded: false, matchesContract: false, events: [] };
  }

  const events = [];
  let matchesContract = false;

  const rawEvents = tx.returnValue ? (tx.resultMetaXdr?.v3()?.sorobanMeta()?.events() ?? []) : [];

  rawEvents.forEach((evt, index) => {
    const contractId = evt.contractId()?.toString('hex');
    if (CONTRACT_ID && contractId && contractId !== CONTRACT_ID) {
      return;
    }

    matchesContract = true;

    const body = evt.body()?.v0();
    if (!body) return;

    const topics = body.topics().map((t) => scValToNative(t));
    if (topics[0] !== 'purchase') return;

    const data = scValToNative(body.data());
    events.push({
      eventIndex: index,
      buyer: String(data.buyer),
      assetId: String(data.assetId ?? data.asset_id ?? ''),
      sharesPurchased: Number(data.sharesPurchased ?? data.shares_purchased ?? 0),
      pricePerShare: Number(data.pricePerShare ?? data.price_per_share ?? 0),
      totalAmount: Number(data.totalAmount ?? data.total_amount ?? 0),
    });
  });

  return {
    found: true,
    succeeded: true,
    matchesContract,
    ledger: tx.ledger,
    txTimestamp: tx.createdAt ? new Date(tx.createdAt * 1000) : new Date(),
    events,
  };
}

module.exports = { verifyPurchaseTransaction };
