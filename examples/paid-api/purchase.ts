// npm run example:purchase              buy the resource (signs a devnet USDC payment)
// npm run example:purchase -- --inspect print the 402 terms and stop; nothing is signed
//
// The payment terms come from this file and the environment, never from the server
// or a model. Configure them before running.
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { createRpc } from '../../src/solana/rpc.ts';
import { loadKeypairFile } from '../../src/solana/signer.ts';
import {
  checkPaymentOnChain, checkResourceUrl, checkTerms, purchase, svmPaymentCreator, DEVNET_USDC, SOLANA_DEVNET, type PaymentTerms,
} from '../../src/x402/client.ts';

const url = checkResourceUrl(process.env.X402_RESOURCE_URL || 'http://localhost:4021/market-data');

if (process.argv.includes('--inspect')) {
  const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  const header = res.headers.get('PAYMENT-REQUIRED');
  console.log(`HTTP ${res.status}`);
  console.log(header ? JSON.stringify(decodePaymentRequiredHeader(header), null, 2) : 'No PAYMENT-REQUIRED header');
  process.exit(0);
}

const keypairPath = process.env.X402_PAYER_KEYPAIR;
if (!keypairPath) {
  console.error('Set X402_PAYER_KEYPAIR to a solana-keygen JSON file for a devnet wallet holding devnet USDC.');
  process.exit(1);
}
const terms: PaymentTerms = {
  network: SOLANA_DEVNET,
  asset: process.env.X402_ASSET || DEVNET_USDC,
  maxAmount: process.env.X402_MAX_AMOUNT || '1000',
  ...(process.env.X402_PAY_TO ? { payTo: process.env.X402_PAY_TO } : {}),
};
if (!terms.payTo) console.warn('X402_PAY_TO is not set: any recipient within the other terms will be paid.');

const payer = await loadKeypairFile(keypairPath);
const result = await purchase(url, terms, payer.address, svmPaymentCreator(payer, checkTerms(terms), process.env.SOLANA_RPC_URL || undefined));
console.log(JSON.stringify(result, null, 2));

if (result.status === 'settled' && result.settlement && result.terms) {
  const onChain = await checkPaymentOnChain(createRpc(), result.settlement.transaction,
    { payer: payer.address, payTo: result.terms.payTo, asset: result.terms.asset, amount: result.terms.amount });
  for (const c of onChain.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`);
  if (!onChain.ok) process.exitCode = 1;
} else {
  process.exitCode = 1;
}
