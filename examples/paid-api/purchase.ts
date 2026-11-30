// npm run example:purchase              buy the resource (signs a devnet USDC payment)
// npm run example:purchase -- --inspect print the 402 terms and stop; nothing is signed
//
// Payment terms come from this file and the environment, never from the server or a
// model. X402_PAY_TO is the recipient you expect; the purchase refuses any other.
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { createRpc, getClusterNetwork, loadKeypairFile, safeErrorMessage } from '../../solana/index.ts';
import {
  createSvmPaymentSigner,
  parsePaymentTerms,
  parseResourceUrl,
  purchase,
  verifySettlement,
  DEVNET_USDC,
  MAX_HEADER_BYTES,
  SOLANA_DEVNET,
  type PaymentTerms,
} from '../../x402/client.ts';

async function inspect(url: URL) {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  await response.body?.cancel();
  const header = response.headers.get('PAYMENT-REQUIRED');
  console.log(`HTTP ${response.status}`);
  console.log(
    header && header.length <= MAX_HEADER_BYTES
      ? JSON.stringify(decodePaymentRequiredHeader(header), null, 2)
      : 'No usable PAYMENT-REQUIRED header',
  );
}

async function buy(url: URL) {
  const keypairPath = process.env.X402_PAYER_KEYPAIR;
  const expectedRecipient = process.env.X402_PAY_TO;
  if (!keypairPath || !expectedRecipient) {
    throw new Error(
      'Set X402_PAYER_KEYPAIR (a devnet wallet holding devnet USDC) and X402_PAY_TO (the recipient you expect)',
    );
  }
  const configuredTerms: PaymentTerms = {
    network: SOLANA_DEVNET,
    asset: process.env.X402_ASSET || DEVNET_USDC,
    expectedRecipient,
    maxAmount: process.env.X402_MAX_AMOUNT || '1000',
  };
  const terms = parsePaymentTerms(configuredTerms);

  // The SDK builds the payment against this RPC: make sure it is the payment's cluster.
  const rpcUrl = process.env.SOLANA_RPC_URL || undefined;
  const rpc = createRpc(rpcUrl);
  if ((await getClusterNetwork(rpc)) !== terms.network) throw new Error('SOLANA_RPC_URL is not a devnet RPC');

  const payer = await loadKeypairFile(keypairPath);
  const result = await purchase(
    url,
    configuredTerms,
    payer.address,
    createSvmPaymentSigner(payer, terms, rpcUrl),
  );
  console.log(JSON.stringify(result, null, 2));
  if (result.status !== 'settlement-reported') {
    process.exitCode = 1;
    return;
  }

  // Settlement so far is the merchant's claim. Check it on-chain against what we signed.
  const verification = await verifySettlement(
    rpc,
    result.settlement.transaction,
    {
      payer: payer.address,
      recipient: terms.expectedRecipient,
      asset: terms.asset,
      amount: result.terms.amount,
      signedTransaction: result.signedTransaction,
    },
    { commitment: 'confirmed', timeoutMs: 30_000 },
  );
  for (const check of verification.checks)
    console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}: ${check.detail}`);
  console.log(
    `Settlement ${verification.verified ? 'verified' : 'NOT verified'} at ${verification.commitment} commitment.`,
  );
  if (!verification.verified) process.exitCode = 1;
}

try {
  const url = parseResourceUrl(process.env.X402_RESOURCE_URL || 'http://localhost:4021/market-data');
  await (process.argv.includes('--inspect') ? inspect(url) : buy(url));
} catch (error) {
  console.error('Purchase example failed:', safeErrorMessage(error));
  process.exitCode = 1;
}
