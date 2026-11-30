// npm run example:transaction -- <SIGNATURE> [--confirmed]
// Reads a transaction (finalized by default) and reports, as separate facts: whether it
// succeeded, which programs it called, which confidential compute verifier instructions it
// contains, and for each Mode B pair whether the committed action hash matches the
// instruction that follows. Optional: ATTESTATION_VERIFIER_PROGRAM_ID, SOLANA_RPC_URL.
import { inspectTransaction, VERIFIER_PROGRAM_ID } from '../../confidential-compute/index.ts';
import { createRpc, parseAddress, safeErrorMessage } from '../../solana/index.ts';

async function main(signature: string) {
  const configuredVerifier = process.env.ATTESTATION_VERIFIER_PROGRAM_ID;
  const verifierProgramId = configuredVerifier
    ? parseAddress(configuredVerifier, 'ATTESTATION_VERIFIER_PROGRAM_ID')
    : VERIFIER_PROGRAM_ID;
  const commitment = process.argv.includes('--confirmed') ? 'confirmed' : 'finalized';
  const inspection = await inspectTransaction(createRpc(process.env.SOLANA_RPC_URL), signature, {
    verifierProgramId,
    commitment,
  });
  if (!inspection.found) {
    console.log(`Transaction not found at ${inspection.commitment} commitment.`);
    process.exitCode = 1;
    return;
  }

  console.log(
    `Slot ${inspection.slot}, block time ${inspection.blockTime ?? 'unknown'}, version ${inspection.version}`,
  );
  console.log(`Read at ${inspection.commitment} commitment`);
  console.log(`Execution: ${inspection.succeeded ? 'succeeded' : `FAILED ${inspection.error ?? ''}`}`);
  console.log(`Programs: ${inspection.programs.join(', ')}`);
  if (inspection.verifierInstructions.length === 0)
    console.log(`No instructions for verifier ${verifierProgramId}.`);
  for (const verifier of inspection.verifierInstructions) {
    const mode = verifier.mode ? ` (Mode ${verifier.mode})` : '';
    const malformed = verifier.malformed ? ` MALFORMED: ${verifier.malformed}` : '';
    console.log(`#${verifier.index} ${verifier.name}${mode}${malformed}`);
    if (verifier.reportSigner) {
      console.log(
        `   report claims signer ${verifier.reportSigner}, measurement ${verifier.reportMeasurement}`,
      );
    }
    if (verifier.actionHash) console.log(`   commits to action hash ${verifier.actionHash}`);
  }
  for (const pair of inspection.modeB) {
    console.log(
      `Mode B #${pair.verifierIndex} -> #${pair.consumerIndex} (${pair.consumerProgram ?? 'none'})`,
    );
    console.log(`   instruction well formed: ${pair.instructionWellFormed ? 'yes' : 'NO'}`);
    const note = pair.note ? ` (${pair.note})` : '';
    console.log(`   action hash matches next instruction: ${pair.actionHashMatches ? 'yes' : 'NO'}${note}`);
    if (pair.consumerProgramMatches !== null) {
      console.log(
        `   consumer program named in the instruction matches: ${pair.consumerProgramMatches ? 'yes' : 'NO'}`,
      );
    }
  }
  if (inspection.verifierInstructions.length > 0) {
    if (inspection.succeeded) {
      console.log(
        `The transaction succeeded at ${inspection.commitment} commitment, so program ${verifierProgramId}`,
      );
      console.log(
        'accepted these instructions. Whether that program and its policy are ones you trust is your decision.',
      );
    } else {
      console.log(
        'The transaction failed, so none of these instructions took effect, whatever the hash comparison says.',
      );
    }
    console.log(
      'This does not show that an off-chain tool call was authorised, or that nothing else happened.',
    );
  }
  if (!inspection.succeeded) process.exitCode = 1;
}

const signature = process.argv[2];
if (!signature) {
  console.error('Usage: npm run example:transaction -- <SIGNATURE> [--confirmed]');
  process.exitCode = 1;
} else {
  await main(signature).catch((error: unknown) => {
    console.error('Inspection failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
