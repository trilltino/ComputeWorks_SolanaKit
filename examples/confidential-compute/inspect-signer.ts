// npm run example:attestation -- <WORKLOAD_PUBLIC_KEY>
// Reads a Mode A attested-signer record and the cluster clock in one finalized snapshot
// and reports three separate results:
//   RECORD INSPECTED                  the record exists and is structurally sound
//   ACTIVE RECORD                     ...and is neither revoked nor expired
//   TRUSTED ACTIVE IDENTITY VERIFIED  ...and matches ATTESTATION_EXPECTED_PLATFORM and
//                                     ATTESTATION_EXPECTED_MEASUREMENT, which you set from a
//                                     source you trust, never from the workload
// Optional: ATTESTATION_VERIFIER_PROGRAM_ID (also becomes the trusted verifier), SOLANA_RPC_URL.
import {
  inspectSignerRecord,
  verifyTrustedSigner,
  PLATFORMS,
  VERIFIER_PROGRAM_ID,
} from '../../confidential-compute/index.ts';
import { createRpc, parseAddress, safeErrorMessage } from '../../solana/index.ts';

async function main(signer: string) {
  const configuredVerifier = process.env.ATTESTATION_VERIFIER_PROGRAM_ID;
  const verifierProgramId = configuredVerifier
    ? parseAddress(configuredVerifier, 'ATTESTATION_VERIFIER_PROGRAM_ID')
    : VERIFIER_PROGRAM_ID;
  const inspection = await inspectSignerRecord(createRpc(process.env.SOLANA_RPC_URL), signer, {
    verifierProgramId,
  });
  const { record, state, clock } = inspection;

  console.log(`Record ${inspection.recordAddress} (verifier ${verifierProgramId})`);
  console.log(`Finalized slot ${inspection.contextSlot}, cluster time ${clock.unixTimestamp}`);
  for (const check of inspection.checks)
    console.log(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}`);
  if (record) {
    console.log(
      `  platform ${record.platform} (${PLATFORMS[record.platform] ?? 'unknown'}), measurement ${record.measurement}`,
    );
    console.log(
      `  registered slot ${record.registeredSlot}, expires slot ${record.expiresSlot}, expires unix ${record.expiresUnix}`,
    );
  }

  const inspected = inspection.checks.every((check) => check.ok);
  console.log(`RECORD INSPECTED: ${inspected ? 'yes' : 'no (see failures above)'}`);
  const active = inspected && state?.active === true;
  let activeDetail = 'no';
  if (active) activeDetail = 'yes';
  else if (state?.revoked) activeDetail = 'no (revoked)';
  else if (state) activeDetail = 'no (expired)';
  console.log(`ACTIVE RECORD: ${activeDetail}`);

  const platform = process.env.ATTESTATION_EXPECTED_PLATFORM;
  const measurement = process.env.ATTESTATION_EXPECTED_MEASUREMENT;
  if (!platform || !measurement) {
    console.log('TRUSTED ACTIVE IDENTITY VERIFIED: not evaluated');
    console.log(
      '  (set ATTESTATION_EXPECTED_PLATFORM and ATTESTATION_EXPECTED_MEASUREMENT from a trusted source)',
    );
  } else {
    const trust = await verifyTrustedSigner(inspection, { platform, measurement, verifierProgramId });
    console.log(`TRUSTED ACTIVE IDENTITY VERIFIED: ${trust.verified ? 'yes' : 'no'}`);
    for (const failure of trust.failures) console.log(`  - ${failure}`);
    if (!trust.verified) process.exitCode = 1;
  }
  console.log('None of these shows the key is still in the enclave or that it performed any action.');
  if (!inspected) process.exitCode = 1;
}

const signer = process.argv[2];
if (!signer) {
  console.error('Usage: npm run example:attestation -- <WORKLOAD_PUBLIC_KEY>');
  process.exitCode = 1;
} else {
  await main(signer).catch((error: unknown) => {
    console.error('Inspection failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
