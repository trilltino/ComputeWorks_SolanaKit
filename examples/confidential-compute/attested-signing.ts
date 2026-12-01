// npm run example:attested-signing -- <UNSIGNED_TRANSACTION_FILE>
// Requests one restricted sidecar signature; fee-payer signing and submission remain separate.
// verifier build fails closed on P-384, so neither is accepted there ("#265" in upstream's docs).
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
