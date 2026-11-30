// npm run example:attested-signing -- <UNSIGNED_TRANSACTION_FILE>
// Asks the official sidecar to add its workload signature to a transaction you built: a file
// holding one base64 wire transaction, legacy or v0, whose fee payer has not signed yet. The
// sidecar signs only what its screen allows (see confidential-compute/signing.ts): verifier
// attestation instructions, and consumer instructions directly after their own workload-bound
// Mode B proof. Prints the signed transaction; adding the fee payer's signature and submitting it
// are separate decisions this example does not make.
// Refuses unless the sidecar reports active and the key it reports has a trusted on-chain record
// (ATTESTATION_EXPECTED_PLATFORM, ATTESTATION_EXPECTED_MEASUREMENT). There is no fallback signer.
//
// Why this kit does not build the file for you, at upstream 53e4e42: the only transaction that adds
// a consumer action is an AMD or Nitro Mode B pair. Upstream's builders (Rust, and a TypeScript SDK
// that is not on npm) need a genuine hardware report and enforce the 1,232-byte legacy and v0 limit,
// which AMD evidence and the recorded Nitro document exceed (a 4,096-byte v1 transaction could hold
// AMD's, but this kit signs only legacy and v0); staged Mode B does not exist; and the shared devnet
// verifier build fails closed on P-384, so neither is accepted there ("#265" in upstream's docs).
// No consumer action can therefore be completed end to end today. A verifier-only transaction still
// needs a live session, which this kit has not demonstrated. This is the call your application makes
// once upstream and your infrastructure can supply a supported transaction.
import { readFileSync, statSync } from 'node:fs';
import {
  createSidecarClient,
  getSidecarStatus,
  requestAttestedSignature,
  verifySidecarIdentity,
  DEFAULT_SIDECAR_URL,
} from '../../confidential-compute/index.ts';
import { createRpc, safeErrorMessage } from '../../solana/index.ts';

async function main(file: string) {
  const platform = process.env.ATTESTATION_EXPECTED_PLATFORM;
  const measurement = process.env.ATTESTATION_EXPECTED_MEASUREMENT;
  if (!platform || !measurement) {
    throw new Error(
      'Set ATTESTATION_EXPECTED_PLATFORM and ATTESTATION_EXPECTED_MEASUREMENT from a trusted source',
    );
  }
  if (statSync(file).size > 4096) throw new Error('transaction file is too large');
  const transaction = readFileSync(file, 'utf8').trim();

  const client = createSidecarClient({ url: process.env.ATTESTATION_SIDECAR_URL || DEFAULT_SIDECAR_URL });
  const status = await getSidecarStatus(client);
  const verifierProgramId = process.env.ATTESTATION_VERIFIER_PROGRAM_ID;
  const identity = await verifySidecarIdentity(createRpc(process.env.SOLANA_RPC_URL), status, {
    platform,
    measurement,
    ...(verifierProgramId ? { verifierProgramId } : {}),
  });
  if (!identity.verified) {
    console.log(`Sidecar key ${status.publicKey} is not a trusted active identity; nothing was sent:`);
    for (const failure of identity.failures) console.log(`  - ${failure}`);
    process.exitCode = 1;
    return;
  }

  const signed = await requestAttestedSignature(client, transaction, status.publicKey);
  console.log(`Signed by ${signed.signer}: ${signed.signature}`);
  console.log('Message unchanged, other signature slots unchanged, signature verified.');
  console.log(signed.signedTransaction);
  console.log('Not submitted. Add the fee payer signature, inspect it, then decide.');
}

const file = process.argv[2];
if (!file) {
  console.error('Usage: npm run example:attested-signing -- <UNSIGNED_TRANSACTION_FILE>');
  process.exitCode = 1;
} else {
  await main(file).catch((error: unknown) => {
    console.error('Attested signing failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
