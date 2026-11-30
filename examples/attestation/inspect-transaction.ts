// npm run example:transaction -- <SIGNATURE> [--confirmed]
// Reads a transaction (finalized by default) and reports, as separate facts: whether it
// succeeded, which programs it called, which confidential compute verifier instructions
// it contains, and for each Mode B pair whether the committed action hash matches the
// instruction that follows. Optional: VERIFIER_PROGRAM_ID, SOLANA_RPC_URL.
import { inspectTransaction, VERIFIER_PROGRAM_ID } from '../../src/attestation/index.ts';
import { createRpc, parseAddress, safeErrorMessage } from '../../src/solana/index.ts';

async function main(signature: string) {
  const verifierProgram = process.env.VERIFIER_PROGRAM_ID
    ? parseAddress(process.env.VERIFIER_PROGRAM_ID, 'VERIFIER_PROGRAM_ID')
    : VERIFIER_PROGRAM_ID;
  const commitment = process.argv.includes('--confirmed') ? 'confirmed' : 'finalized';
  const t = await inspectTransaction(createRpc(process.env.SOLANA_RPC_URL), signature, {
    verifierProgram,
    commitment,
  });
  if (!t.found) {
    console.log(`Transaction not found at ${t.commitment} commitment.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `Slot ${t.slot}, block time ${t.blockTime ?? 'unknown'}, version ${t.version}, read at ${t.commitment} commitment`,
  );
  console.log(`Execution: ${t.succeeded ? 'succeeded' : `FAILED ${t.error ?? ''}`}`);
  console.log(`Programs: ${t.programs.join(', ')}`);
  if (t.verifierInstructions.length === 0) console.log(`No instructions for verifier ${verifierProgram}.`);
  for (const v of t.verifierInstructions) {
    console.log(
      `#${v.index} ${v.name}${v.mode ? ` (Mode ${v.mode})` : ''}${v.malformed ? ` MALFORMED: ${v.malformed}` : ''}`,
    );
    if (v.reportSigner) {
      console.log(`   report claims signer ${v.reportSigner}, measurement ${v.reportMeasurement}`);
    }
    if (v.actionHash) console.log(`   commits to action hash ${v.actionHash}`);
  }
  for (const p of t.modeB) {
    console.log(`Mode B #${p.verifierIndex} -> #${p.consumerIndex} (${p.consumerProgram ?? 'none'})`);
    console.log(`   instruction well formed: ${p.instructionWellFormed ? 'yes' : 'NO'}`);
    console.log(
      `   action hash matches next instruction: ${p.actionHashMatches ? 'yes' : 'NO'}${p.note ? ` (${p.note})` : ''}`,
    );
    if (p.consumerProgramMatches !== null) {
      console.log(
        `   consumer program named in the instruction matches: ${p.consumerProgramMatches ? 'yes' : 'NO'}`,
      );
    }
  }
  if (t.verifierInstructions.length > 0) {
    console.log(
      t.succeeded
        ? `The transaction succeeded at ${t.commitment} commitment, so program ${verifierProgram} accepted these instructions. Whether that program and its policy are ones you trust is your decision.`
        : 'The transaction failed, so none of these instructions took effect, whatever the hash comparison says.',
    );
    console.log(
      'This does not show that an off-chain tool call was authorised, or that nothing else happened.',
    );
  }
  if (!t.succeeded) process.exitCode = 1;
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
