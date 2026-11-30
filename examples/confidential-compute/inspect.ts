// One read-only confidential-compute inspection CLI:
//   npm run example:confidential-inspect -- signer <WORKLOAD_PUBLIC_KEY>
//   npm run example:confidential-inspect -- transaction <SIGNATURE> [--confirmed]
//   npm run example:confidential-inspect -- sidecar
//
// Decoding, an active record, trust against external expectations, transaction
// success and a valid action commitment are separate facts. This command signs nothing.
import {
  createSidecarClient,
  getSidecarStatus,
  inspectSignerRecord,
  inspectTransaction,
  verifySidecarIdentity,
  verifyTrustedSigner,
  DEFAULT_SIDECAR_URL,
  PLATFORMS,
  VERIFIER_PROGRAM_ID,
} from '../../confidential-compute/index.ts';
import { createRpc, parseAddress, safeErrorMessage } from '../../solana/index.ts';

function verifierProgramId() {
  const configured = process.env.ATTESTATION_VERIFIER_PROGRAM_ID;
  return configured ? parseAddress(configured, 'ATTESTATION_VERIFIER_PROGRAM_ID') : VERIFIER_PROGRAM_ID;
}

async function inspectSigner(signer: string) {
  const verifier = verifierProgramId();
  const inspection = await inspectSignerRecord(createRpc(process.env.SOLANA_RPC_URL), signer, {
    verifierProgramId: verifier,
  });
  console.log(`Record ${inspection.recordAddress} (verifier ${verifier})`);
  console.log(`Finalized slot ${inspection.contextSlot}, cluster time ${inspection.clock.unixTimestamp}`);
  for (const check of inspection.checks) {
    console.log(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}`);
  }
  const { record, state } = inspection;
  if (record) {
    console.log(
      `  platform ${record.platform} (${PLATFORMS[record.platform] ?? 'unknown'}), measurement ${record.measurement}`,
    );
    console.log(
      `  registered slot ${record.registeredSlot}, expires slot ${record.expiresSlot}, expires unix ${record.expiresUnix}`,
    );
  }
  const inspected = inspection.checks.every((check) => check.ok);
  const active = inspected && state?.active === true;
  console.log(`RECORD INSPECTED: ${inspected ? 'yes' : 'no'}`);
  let activeDetail = 'no';
  if (active) activeDetail = 'yes';
  else if (state?.revoked) activeDetail = 'no (revoked)';
  else if (state && !state.active) activeDetail = 'no (expired)';
  console.log(`ACTIVE RECORD: ${activeDetail}`);

  const platform = process.env.ATTESTATION_EXPECTED_PLATFORM;
  const measurement = process.env.ATTESTATION_EXPECTED_MEASUREMENT;
  if (!platform || !measurement) {
    console.log('TRUSTED ACTIVE IDENTITY VERIFIED: not evaluated');
    console.log('  Set trusted ATTESTATION_EXPECTED_PLATFORM and ATTESTATION_EXPECTED_MEASUREMENT.');
  } else {
    const trust = await verifyTrustedSigner(inspection, {
      platform,
      measurement,
      verifierProgramId: verifier,
    });
    console.log(`TRUSTED ACTIVE IDENTITY VERIFIED: ${trust.verified ? 'yes' : 'no'}`);
    for (const failure of trust.failures) console.log(`  - ${failure}`);
    if (!trust.verified) process.exitCode = 1;
  }
  console.log('This does not prove that the key is still inside an enclave or performed an action.');
  if (!inspected) process.exitCode = 1;
}

async function inspectAttestationTransaction(signature: string, confirmed: boolean) {
  const verifier = verifierProgramId();
  const inspection = await inspectTransaction(createRpc(process.env.SOLANA_RPC_URL), signature, {
    verifierProgramId: verifier,
    commitment: confirmed ? 'confirmed' : 'finalized',
  });
  if (!inspection.found) {
    console.log(`Transaction not found at ${inspection.commitment} commitment.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Slot ${inspection.slot}, version ${inspection.version}, read at ${inspection.commitment} commitment`,
  );
  console.log(`Execution: ${inspection.succeeded ? 'succeeded' : `FAILED ${inspection.error ?? ''}`}`);
  console.log(`Programs: ${inspection.programs.join(', ')}`);
  if (inspection.verifierInstructions.length === 0) {
    console.log(`No instructions for verifier ${verifier}.`);
  }
  for (const instruction of inspection.verifierInstructions) {
    const mode = instruction.mode ? ` (Mode ${instruction.mode})` : '';
    const malformed = instruction.malformed ? ` MALFORMED: ${instruction.malformed}` : '';
    console.log(`#${instruction.index} ${instruction.name}${mode}${malformed}`);
    if (instruction.reportSigner) {
      console.log(
        `   report claims signer ${instruction.reportSigner}, measurement ${instruction.reportMeasurement}`,
      );
    }
    if (instruction.actionHash) console.log(`   commits to action hash ${instruction.actionHash}`);
  }
  for (const pair of inspection.modeB) {
    console.log(
      `Mode B #${pair.verifierIndex} -> #${pair.consumerIndex} (${pair.consumerProgram ?? 'none'})`,
    );
    console.log(`   instruction well formed: ${pair.instructionWellFormed ? 'yes' : 'NO'}`);
    console.log(
      `   action hash matches: ${pair.actionHashMatches ? 'yes' : 'NO'}${pair.note ? ` (${pair.note})` : ''}`,
    );
    if (pair.consumerProgramMatches !== null) {
      console.log(`   consumer program matches: ${pair.consumerProgramMatches ? 'yes' : 'NO'}`);
    }
  }
  console.log(
    inspection.succeeded
      ? 'Execution shows that this program accepted the instructions, not that you should trust its policy.'
      : 'The transaction failed, so none of its instructions took effect.',
  );
  if (!inspection.succeeded) process.exitCode = 1;
}

async function inspectSidecar() {
  const client = createSidecarClient({
    url: process.env.ATTESTATION_SIDECAR_URL || DEFAULT_SIDECAR_URL,
  });
  const status = await getSidecarStatus(client);
  console.log(`Sidecar ${client.url.origin}: ${status.enclaveMode}, key ${status.publicKey}`);
  console.log(`  attestation_status ${status.attestationStatus}`);
  console.log(
    `  expires slot ${status.expiresSlot ?? 'n/a'} (current ${status.currentSlot ?? 'n/a'}), unix ${status.expiresUnixTimestamp ?? 'n/a'}`,
  );
  console.log(`SIDECAR REPORTS ACTIVE: ${status.attestationStatus === 'active' ? 'yes' : 'no'}`);
  const rpc = createRpc(process.env.SOLANA_RPC_URL);
  const platform = process.env.ATTESTATION_EXPECTED_PLATFORM;
  const measurement = process.env.ATTESTATION_EXPECTED_MEASUREMENT;
  if (!platform || !measurement) {
    const inspection = await inspectSignerRecord(rpc, status.publicKey, {
      verifierProgramId: verifierProgramId(),
    });
    const sound = inspection.checks.every((check) => check.ok);
    console.log(`On-chain record of that key: ${sound ? 'inspected' : 'missing or malformed'}`);
    console.log(`  active: ${sound && inspection.state?.active === true ? 'yes' : 'no'}`);
    console.log('BACKEND MATCHES / ON-CHAIN RECORD TRUSTED: not evaluated');
    return;
  }
  const identity = await verifySidecarIdentity(rpc, status, {
    platform,
    measurement,
    verifierProgramId: verifierProgramId(),
  });
  console.log(`BACKEND MATCHES: ${identity.backendMatches ? 'yes' : 'no'}`);
  console.log(`ON-CHAIN RECORD TRUSTED: ${identity.trust.verified ? 'yes' : 'no'}`);
  console.log(
    `Consumer instructions: ${identity.consumerSigningSupported ? 'this backend needs workload-bound Mode B evidence, which upstream cannot currently land (see README)' : 'not signable by this backend'}`,
  );
  for (const failure of identity.failures) console.log(`  - ${failure}`);
  if (!identity.verified) process.exitCode = 1;
}

async function main() {
  const [mode, value] = process.argv.slice(2);
  if (mode === 'signer' && value) return inspectSigner(value);
  if (mode === 'transaction' && value) {
    return inspectAttestationTransaction(value, process.argv.includes('--confirmed'));
  }
  if (mode === 'sidecar' && value === undefined) return inspectSidecar();
  throw new Error(
    'Usage: npm run example:confidential-inspect -- signer <KEY> | transaction <SIGNATURE> [--confirmed] | sidecar',
  );
}

await main().catch((error: unknown) => {
  console.error('Confidential inspection failed:', safeErrorMessage(error));
  process.exitCode = 1;
});
