// npm run example:attestation -- <WORKLOAD_PUBLIC_KEY>
// Reads a Mode A attested-signer record and the cluster clock in one finalized
// snapshot, and reports two separate results:
//   RECORD INSPECTED                  what is on-chain, structurally checked
//   TRUSTED ACTIVE IDENTITY VERIFIED  only when EXPECTED_PLATFORM and EXPECTED_MEASUREMENT
//                                     are set from a source you trust (never from the workload)
// Optional: VERIFIER_PROGRAM_ID, SOLANA_RPC_URL.
import { inspectSignerRecord, verifyTrustedSigner, PLATFORMS, VERIFIER_PROGRAM_ID } from '../../src/attestation/accounts.ts';
import { createRpc, parseAddress } from '../../src/solana/rpc.ts';

const signer = process.argv[2];
if (!signer) {
  console.error('Usage: npm run example:attestation -- <WORKLOAD_PUBLIC_KEY>');
  process.exit(1);
}
try {
  const programId = process.env.VERIFIER_PROGRAM_ID ? parseAddress(process.env.VERIFIER_PROGRAM_ID, 'VERIFIER_PROGRAM_ID') : VERIFIER_PROGRAM_ID;
  const inspection = await inspectSignerRecord(createRpc(), signer, programId);
  const { record, state, clock } = inspection;
  console.log(`Record ${inspection.recordAddress} (program ${programId}), finalized slot ${inspection.contextSlot}, cluster time ${clock.unixTimestamp}`);
  for (const c of inspection.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}: ${c.detail}`);
  if (record && state) {
    console.log(`  platform ${record.platform} (${PLATFORMS[record.platform] ?? 'unknown'}), measurement ${record.measurement}`);
    console.log(`  registered slot ${record.registeredSlot}, expires slot ${record.expiresSlot}, expires unix ${record.expiresUnix}`);
    console.log(`  state: ${state.revoked ? 'REVOKED' : state.active ? 'active' : 'EXPIRED'}`);
  }
  const structural = inspection.checks.every((c) => c.ok);
  console.log(`RECORD INSPECTED: ${structural ? 'yes' : 'no (see failures above)'}`);

  const platform = process.env.EXPECTED_PLATFORM;
  const measurement = process.env.EXPECTED_MEASUREMENT;
  if (!platform || !measurement) {
    console.log('TRUSTED ACTIVE IDENTITY VERIFIED: not evaluated (set EXPECTED_PLATFORM and EXPECTED_MEASUREMENT from a trusted source)');
  } else {
    const trust = verifyTrustedSigner(inspection, { platform, measurement });
    console.log(`TRUSTED ACTIVE IDENTITY VERIFIED: ${trust.verified ? 'yes' : 'no'}`);
    for (const f of trust.failures) console.log(`  - ${f}`);
    if (!trust.verified) process.exitCode = 1;
  }
  console.log('Neither result says what the workload did or was able to do.');
  if (!structural) process.exitCode = 1;
} catch (error) {
  console.error('Inspection failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
}
