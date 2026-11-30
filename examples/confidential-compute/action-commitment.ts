// npm run example:action-commitment -- [<INSTRUCTION_DATA_HEX>]
// For one consumer instruction, computes the V3 action hash and the Mode B commitment
// SHA-256(slotHash || actionHash || consumer) over the newest SlotHashes entry: the 32 bytes a
// Mode B hardware report must bind (REPORT_DATA[32..64] on AMD SEV-SNP, the document nonce on AWS
// Nitro). Reads two RPC values; signs and sends nothing, and cannot produce the report itself:
// only code inside a confidential VM or enclave can.
// The consumer is ATTESTATION_CONSUMER_PROGRAM_ID (default: upstream's devnet reference consumer);
// the instruction's only account is a throwaway fee payer that signs.
import {
  AccountRole,
  appendTransactionMessageInstruction,
  compileTransaction,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import {
  computeCommitment,
  getSlotHashNonce,
  hashCompiledAction,
  AMD_MODE_B_INSTRUCTION_DATA_SIZE,
  MAX_NONCE_AGE_SLOTS,
} from '../../confidential-compute/index.ts';
import {
  createRpc,
  decodeMessage,
  generateDevKey,
  parseAddress,
  safeErrorMessage,
  PACKET_DATA_SIZE,
} from '../../solana/index.ts';

/** solana-foundation/confidential-compute README §6: the grantee's devnet reference consumer. */
const REFERENCE_CONSUMER = 'A5cSGHXvQmAejZSVu3D1HwMuaVBJnrt2khz7GVy4cUZZ';
/** README §4: the recorded AWS Nitro hardware COSE document, and the instruction header before it. */
const NITRO_DOCUMENT_BYTES = 4526;
const NITRO_HEADER_BYTES = 53;
/** SIMD-0296: the size limit of the v1 transaction format. */
const V1_TRANSACTION_BYTES = 4096;

async function main(dataHex: string) {
  if (!/^([0-9a-f]{2}){1,512}$/i.test(dataHex))
    throw new TypeError('instruction data must be 1 to 512 hex bytes');
  const consumer = parseAddress(
    process.env.ATTESTATION_CONSUMER_PROGRAM_ID || REFERENCE_CONSUMER,
    'ATTESTATION_CONSUMER_PROGRAM_ID',
  );
  const rpc = createRpc(process.env.SOLANA_RPC_URL);
  const payer = await generateDevKey();
  const [{ value: blockhash }, nonce] = await Promise.all([
    rpc.getLatestBlockhash({ commitment: 'confirmed' }).send({ abortSignal: AbortSignal.timeout(15_000) }),
    getSlotHashNonce(rpc),
  ]);

  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(payer.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) =>
      appendTransactionMessageInstruction(
        {
          programAddress: consumer,
          accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER }],
          data: Buffer.from(dataHex, 'hex'),
        },
        m,
      ),
  );
  const compiled = decodeMessage(Uint8Array.from(compileTransaction(message).messageBytes));
  const actionHash = hashCompiledAction(compiled, 0);
  const commitment = computeCommitment(nonce.slotHash, actionHash, consumer);

  console.log(`Consumer ${consumer}, data ${dataHex}, account ${payer.address} (writable signer)`);
  console.log(`Action hash (V3):   ${Buffer.from(actionHash).toString('hex')}`);
  console.log(`Slot hash nonce:    slot ${nonce.slot} ${Buffer.from(nonce.slotHash).toString('hex')}`);
  console.log(`Mode B commitment:  ${Buffer.from(commitment).toString('hex')}`);
  console.log(`The verifier rejects this nonce once it is more than ${MAX_NONCE_AGE_SLOTS} slots old.`);
  console.log('Effective privileges come from the final message: recompute on the exact message you submit.');
  console.log("Mode B verifier instruction data. Upstream's Mode B builders make legacy and v0 only, which");
  console.log(
    `hold ${PACKET_DATA_SIZE} bytes; devnet also accepts v1 transactions of up to ${V1_TRANSACTION_BYTES} bytes.`,
  );
  console.log(
    `  AMD SEV-SNP: ${AMD_MODE_B_INSTRUCTION_DATA_SIZE} bytes: too large for legacy and v0, small enough for v1`,
  );
  console.log(
    `  AWS Nitro:   ${NITRO_HEADER_BYTES} + ${NITRO_DOCUMENT_BYTES}-byte hardware document = ${NITRO_HEADER_BYTES + NITRO_DOCUMENT_BYTES} bytes: too large for every format`,
  );
  console.log("  In any format, upstream's on-chain build currently rejects both: it cannot verify P-384.");
  console.log('  GCP Confidential Space: 53 + JWT; it may fit, but its evidence binds no workload key,');
  console.log('  so the sidecar will not sign a consumer instruction with it.');
}

await main(process.argv[2] ?? '00').catch((error: unknown) => {
  console.error('Action commitment failed:', safeErrorMessage(error));
  process.exitCode = 1;
});
