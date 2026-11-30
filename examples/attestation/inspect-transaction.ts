// npm run example:transaction -- <SIGNATURE>
// Fetches a transaction and reports: did it succeed, which programs it called, which
// confidential compute verifier instructions it contains, and for each Mode B pair
// whether the committed action hash matches the instruction that follows.
// Optional: VERIFIER_PROGRAM_ID, SOLANA_RPC_URL.
import { inspectTransaction } from '../../src/attestation/transactions.ts';
import { VERIFIER_PROGRAM_ID } from '../../src/attestation/accounts.ts';
import { createRpc, parseAddress } from '../../src/solana/rpc.ts';

const signature = process.argv[2];
if (!signature) {
  console.error('Usage: npm run example:transaction -- <SIGNATURE>');
  process.exit(1);
}
try {
  const programId = process.env.VERIFIER_PROGRAM_ID ? parseAddress(process.env.VERIFIER_PROGRAM_ID, 'VERIFIER_PROGRAM_ID') : VERIFIER_PROGRAM_ID;
  const t = await inspectTransaction(createRpc(), signature, programId);
  if (!t.found) {
    console.log('Transaction not found at confirmed commitment.');
    process.exit(1);
  }
  console.log(`Slot ${t.slot}, block time ${t.blockTime ?? 'unknown'}, version ${t.version}`);
  console.log(`Execution: ${t.succeeded ? 'succeeded' : `FAILED ${t.error ?? ''}`}`);
  console.log(`Programs: ${t.programs.join(', ')}`);
  if (t.verifierInstructions.length === 0) console.log(`No instructions for verifier ${programId}.`);
  for (const v of t.verifierInstructions) {
    console.log(`#${v.index} ${v.name}${v.mode ? ` (Mode ${v.mode})` : ''}${v.malformed ? ` MALFORMED: ${v.malformed}` : ''}`);
    if (v.reportSigner) console.log(`   report claims signer ${v.reportSigner}, measurement ${v.reportMeasurement}`);
    if (v.actionHash) console.log(`   commits to action hash ${v.actionHash}`);
  }
  for (const p of t.modeB) {
    console.log(`Mode B #${p.verifierIndex} -> #${p.consumerIndex} (${p.consumerProgram ?? 'none'}): action hash ${p.actionHashMatches ? 'MATCHES' : 'DOES NOT MATCH'}${p.note ? ` (${p.note})` : ''}`);
    if (p.consumerProgramMatches === false) console.log('   consumer program named in the verifier instruction differs from the next instruction');
  }
  if (t.verifierInstructions.length > 0) {
    console.log(t.succeeded ? 'The transaction succeeded, so the on-chain program accepted the evidence in these instructions.'
      : 'The transaction failed, so none of these instructions took effect.');
    console.log('This does not show that an off-chain tool call was authorised, or that nothing else happened.');
  }
  if (!t.succeeded) process.exitCode = 1;
} catch (error) {
  console.error('Inspection failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
}
