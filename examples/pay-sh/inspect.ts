// npm run example:pay-sh -- <URL>
// One unpaid GET to a paid API, for example one from the pay.sh catalogue
// (https://catalog.pay.sh/v1/skills.json): reports whether it speaks x402 v2 or another protocol
// such as MPP, and every offer. With X402_PAY_TO and X402_MAX_AMOUNT set (plus X402_NETWORK,
// devnet or mainnet, and X402_ASSET, required for mainnet) it also says whether your terms accept
// each offer, as example:purchase would. Signs and pays nothing.
import { safeErrorMessage } from '../../solana/index.ts';
import {
  inspectPaymentChallenge,
  parseResourceUrl,
  DEVNET_USDC,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type PaymentTerms,
} from '../../x402/client.ts';

function configuredTerms(): PaymentTerms | undefined {
  const expectedRecipient = process.env.X402_PAY_TO;
  const maxAmount = process.env.X402_MAX_AMOUNT;
  if (!expectedRecipient || !maxAmount) return undefined;
  const mainnet = process.env.X402_NETWORK === 'mainnet';
  if (!mainnet && process.env.X402_NETWORK && process.env.X402_NETWORK !== 'devnet') {
    throw new Error('X402_NETWORK must be devnet or mainnet');
  }
  const asset = process.env.X402_ASSET || (mainnet ? undefined : DEVNET_USDC);
  if (!asset) throw new Error('Set X402_ASSET explicitly for mainnet terms');
  // allowMainnet only lets mainnet terms be evaluated here: inspection never signs.
  return {
    network: mainnet ? SOLANA_MAINNET : SOLANA_DEVNET,
    asset,
    expectedRecipient,
    maxAmount,
    allowMainnet: true,
  };
}

async function main(resource: string) {
  const terms = configuredTerms();
  const challenge = await inspectPaymentChallenge(parseResourceUrl(resource), terms ? { terms } : {});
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
  if (!terms)
    console.log(
      'Terms not evaluated: set X402_PAY_TO and X402_MAX_AMOUNT (the merchant never decides them).',
    );
  else
    console.log(
      `purchase() would sign: ${challenge.selectedIndex === null ? 'nothing' : `#${challenge.selectedIndex}`}`,
    );
  console.log('Nothing was signed or paid.');
}

const resource = process.argv[2];
if (!resource) {
  console.error('Usage: npm run example:pay-sh -- <URL>');
  process.exitCode = 1;
} else {
  await main(resource).catch((error: unknown) => {
    console.error('Inspection failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
