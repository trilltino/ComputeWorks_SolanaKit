// npm run example:purchase -- --inspect <URL>  inspect terms; signs nothing
// npm run example:purchase                     buy X402_RESOURCE_URL
//
// The recipient, asset, network and cap come from operator configuration, never from
// the server or a model. A mainnet purchase additionally requires --mainnet.
import { createRpc, getClusterIdentity, loadKeypairFile, safeErrorMessage } from '../../solana/index.ts';
import {
  createSvmPaymentSigner,
  inspectPaymentChallenge,
  parsePaymentTerms,
  purchase,
  verifySettlement,
  DEVNET_USDC,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type PaymentChallenge,
  type PaymentTerms,
} from '../../x402/client.ts';

function configuredTerms(required: boolean): PaymentTerms | undefined {
  const expectedRecipient = process.env.X402_PAY_TO;
  if (!expectedRecipient) {
    if (!required) return undefined;
    throw new Error('Set X402_PAY_TO to the recipient you expect');
  }
  const networkName = process.env.X402_NETWORK || 'devnet';
  if (networkName === 'devnet') {
    return {
      network: SOLANA_DEVNET,
      asset: process.env.X402_ASSET || DEVNET_USDC,
      expectedRecipient,
      maxAmount: process.env.X402_MAX_AMOUNT || '1000',
    };
  }
  if (networkName !== 'mainnet') throw new Error('X402_NETWORK must be devnet or mainnet');
  const asset = process.env.X402_ASSET;
  const maxAmount = process.env.X402_MAX_AMOUNT;
  if (!asset || !maxAmount) {
    throw new Error('Mainnet terms require X402_ASSET and X402_MAX_AMOUNT');
  }
  if (required && !process.argv.includes('--mainnet')) {
    throw new Error('Mainnet spends real funds: pass --mainnet');
  }
  return {
    network: SOLANA_MAINNET,
    asset,
    expectedRecipient,
    maxAmount,
    allowMainnet: true,
  };
}

function printInspection(challenge: PaymentChallenge, evaluated: boolean) {
  if (challenge.kind !== 'x402') {
    console.log(
      `HTTP ${challenge.httpStatus}: ${challenge.kind === 'refused' ? challenge.reason : 'no payment required'}`,
    );
    if (challenge.kind === 'refused') process.exitCode = 1;
    return;
  }
  console.log(`x402 v2 for ${challenge.resource}`);
  console.log(
    `  extensions: ${challenge.extensions.join(', ') || 'none'}${challenge.extensionProblem ? ` (${challenge.extensionProblem})` : ''}`,
  );
  for (const offer of challenge.offers) {
    console.log(
      `  #${offer.index} ${offer.scheme} ${offer.network} ${offer.amount} of ${offer.asset} to ${offer.payTo}`,
    );
    console.log(`      ${offer.verdict}${offer.reason ? `: ${offer.reason}` : ''}`);
  }
  console.log(
    evaluated
      ? `purchase() would sign: ${challenge.selectedIndex === null ? 'nothing' : `#${challenge.selectedIndex}`}`
      : 'Terms not evaluated: set X402_PAY_TO to compare offers with your configured terms.',
  );
  console.log('Nothing was signed or paid.');
}

async function inspect(url: string) {
  const terms = configuredTerms(false);
  const challenge = await inspectPaymentChallenge(url, terms ? { terms } : {});
  printInspection(challenge, terms !== undefined);
}

async function buy(url: string) {
  const keypairPath = process.env.X402_PAYER_KEYPAIR;
  if (!keypairPath) throw new Error('Set X402_PAYER_KEYPAIR to a wallet holding the payment asset');
  const configured = configuredTerms(true);
  if (!configured) throw new Error('payment terms are missing');
  const terms = parsePaymentTerms(configured);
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
  for (const check of verification.checks) {
    console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}: ${check.detail}`);
  }
  console.log(`Settlement ${verification.verified ? 'verified' : 'NOT verified'}.`);
  if (!verification.verified) process.exitCode = 1;
}

try {
  const inspectIndex = process.argv.indexOf('--inspect');
  if (inspectIndex >= 0) {
    const resource = process.argv[inspectIndex + 1];
    if (!resource || resource.startsWith('--')) {
      throw new Error('Usage: npm run example:purchase -- --inspect <URL>');
    }
    await inspect(resource);
  } else {
    // A mistyped inspection (for example without npm's "--") must never turn into a purchase.
    if (process.argv.slice(2).some((argument) => argument !== '--mainnet')) {
      throw new Error('A purchase takes only --mainnet; set X402_RESOURCE_URL, or use --inspect <URL>');
    }
    await buy(process.env.X402_RESOURCE_URL || 'http://localhost:4021/market-data');
  }
} catch (error) {
  console.error('Purchase example failed:', safeErrorMessage(error));
  process.exitCode = 1;
}
