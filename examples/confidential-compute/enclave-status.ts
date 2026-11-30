// npm run example:enclave-status
// Reads the sidecar's status (ATTESTATION_SIDECAR_URL, default http://127.0.0.1:8080) and the
// on-chain record of the key it reports, and prints separate results:
//   SIDECAR REPORTS ACTIVE   the sidecar's own claim: live, confirmed on-chain, unexpired
//   BACKEND MATCHES          its enclave mode is ATTESTATION_EXPECTED_PLATFORM
//   ON-CHAIN RECORD TRUSTED  the record matches ATTESTATION_EXPECTED_PLATFORM and
//                            ATTESTATION_EXPECTED_MEASUREMENT, which you set from a trusted source
// Signs nothing. A dry-run or mock sidecar reports "simulated" and is never trusted.
// Optional: ATTESTATION_VERIFIER_PROGRAM_ID, SOLANA_RPC_URL.
import {
  createSidecarClient,
  getSidecarStatus,
  inspectSignerRecord,
  verifySidecarIdentity,
  DEFAULT_SIDECAR_URL,
  VERIFIER_PROGRAM_ID,
} from '../../confidential-compute/index.ts';
import { createRpc, parseAddress, safeErrorMessage } from '../../solana/index.ts';

async function main() {
  const client = createSidecarClient({ url: process.env.ATTESTATION_SIDECAR_URL || DEFAULT_SIDECAR_URL });
  const status = await getSidecarStatus(client);
  console.log(`Sidecar ${client.url.origin}: ${status.enclaveMode}, key ${status.publicKey}`);
  console.log(`  attestation_status ${status.attestationStatus}`);
  console.log(
    `  expires slot ${status.expiresSlot ?? 'n/a'} (current ${status.currentSlot ?? 'n/a'}), unix ${status.expiresUnixTimestamp ?? 'n/a'}`,
  );
  console.log(`SIDECAR REPORTS ACTIVE: ${status.attestationStatus === 'active' ? 'yes' : 'no'}`);

  const rpc = createRpc(process.env.SOLANA_RPC_URL);
  const configuredVerifier = process.env.ATTESTATION_VERIFIER_PROGRAM_ID;
  const platform = process.env.ATTESTATION_EXPECTED_PLATFORM;
  const measurement = process.env.ATTESTATION_EXPECTED_MEASUREMENT;
  if (!platform || !measurement) {
    const verifierProgramId = configuredVerifier
      ? parseAddress(configuredVerifier, 'ATTESTATION_VERIFIER_PROGRAM_ID')
      : VERIFIER_PROGRAM_ID;
    const inspection = await inspectSignerRecord(rpc, status.publicKey, { verifierProgramId });
    const sound = inspection.checks.every((check) => check.ok);
    console.log(`On-chain record of that key: ${sound ? 'inspected' : 'missing or malformed'}`);
    console.log(`  active: ${sound && inspection.state?.active === true ? 'yes' : 'no'}`);
    console.log('BACKEND MATCHES / ON-CHAIN RECORD TRUSTED: not evaluated');
    console.log(
      '  (set ATTESTATION_EXPECTED_PLATFORM and ATTESTATION_EXPECTED_MEASUREMENT from a trusted source)',
    );
    return;
  }

  const identity = await verifySidecarIdentity(rpc, status, {
    platform,
    measurement,
    ...(configuredVerifier ? { verifierProgramId: configuredVerifier } : {}),
  });
  console.log(`BACKEND MATCHES: ${identity.backendMatches ? 'yes' : 'no'}`);
  console.log(`ON-CHAIN RECORD TRUSTED: ${identity.trust.verified ? 'yes' : 'no'}`);
  for (const failure of identity.failures) console.log(`  - ${failure}`);
  console.log(
    `Consumer instructions: ${identity.consumerSigningSupported ? 'signable with workload-bound Mode B evidence' : 'not signable by this backend (verifier-only)'}`,
  );
  console.log('None of these shows that the key is still in the enclave, or authorises any action.');
  if (!identity.verified) process.exitCode = 1;
}

await main().catch((error: unknown) => {
  console.error('Enclave status failed:', safeErrorMessage(error));
  process.exitCode = 1;
});
