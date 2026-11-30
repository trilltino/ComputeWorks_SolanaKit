// npm run example:purchase              buy the resource (signs a devnet USDC payment)
// npm run example:purchase -- --inspect print the 402 offers and stop; nothing is signed
//
// Payment terms come from this file and the environment, never from the server or a model.
// X402_PAY_TO is the recipient you expect; the purchase refuses any other. Mainnet (for example a
// service from the pay.sh catalogue) needs X402_NETWORK=mainnet, X402_ASSET and the --mainnet flag.
import { createRpc, getClusterIdentity, loadKeypairFile, safeErrorMessage } from '../../solana/index.ts';
import {
  createSvmPaymentSigner,
  inspectPaymentChallenge,
  parsePaymentTerms,
  parseResourceUrl,
  purchase,
  verifySettlement,
  DEVNET_USDC,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type PaymentTerms,
} from '../../x402/client.ts';

async function inspect(url: URL) {
  const challenge = await inspectPaymentChallenge(url);
  console.log(JSON.stringify(challenge, null, 2));
}

function configuredTerms(): PaymentTerms {
  const expectedRecipient = process.env.X402_PAY_TO;
  if (!expectedRecipient) throw new Error('Set X402_PAY_TO to the recipient you expect');
  const network = process.env.X402_NETWORK || 'devnet';
  if (network === 'devnet') {
    return {
      network: SOLANA_DEVNET,
      asset: process.env.X402_ASSET || DEVNET_USDC,
      expectedRecipient,
      maxAmount: process.env.X402_MAX_AMOUNT || '1000',
    };
  }
  if (network !== 'mainnet') throw new Error('X402_NETWORK must be devnet or mainnet');
  const asset = process.env.X402_ASSET;
  const maxAmount = process.env.X402_MAX_AMOUNT;
  if (!asset || !maxAmount || !process.argv.includes('--mainnet')) {
    throw new Error('Mainnet spends real funds: set X402_ASSET and X402_MAX_AMOUNT and pass --mainnet');
  }
  return { network: SOLANA_MAINNET, asset, expectedRecipient, maxAmount, allowMainnet: true };
}

async function buy(url: URL) {
  const keypairPath = process.env.X402_PAYER_KEYPAIR;
  if (!keypairPath) throw new Error('Set X402_PAYER_KEYPAIR to a wallet holding the payment asset');
  const configured = configuredTerms();
  const terms = parsePaymentTerms(configured);

  // The SDK builds the payment against this RPC: it must be the payment's real cluster, not a
  // simulator that forks it (a Surfpool sandbox reports mainnet's genesis hash).
  const rpcUrl = process.env.SOLANA_RPC_URL || undefined;
  const rpc = createRpc(rpcUrl);
  const identity = await getClusterIdentity(rpc);
  if (identity.network !== terms.network || identity.simulator !== null) {
    throw new Error(`SOLANA_RPC_URL is ${identity.simulator ?? identity.network}, not ${terms.network}`);
  }

  const payer = await loadKeypairFile(keypairPath);
  const result = await purchase(url, configured, payer.address, createSvmPaymentSigner(payer, terms, rpcUrl));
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
