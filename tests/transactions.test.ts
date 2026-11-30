// Offline: Mode B action commitments and transaction inspection. The Nitro Mode B
// message is upstream's SDK test vector (synthetic keys, no real hardware document);
// every other message here is synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  createTransactionMessage,
  decompileTransactionMessage,
  getAddressEncoder,
  getBase58Decoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
} from '@solana/kit';
import { computeCommitment, hashAction, hashCompiledAction } from '../confidential-compute/action-hash.ts';
import {
  decodeVerifierInstruction,
  inspectMessage,
  inspectTransaction,
} from '../confidential-compute/transactions.ts';
import { decodeMessage, type CompiledMessage } from '../solana/message.ts';
import { addressOf, b64, BLOCKHASH, fakeRpc, filled } from './helpers.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/upstream-wire-compat.json', import.meta.url), 'utf8'),
);
const PID = addressOf(filled(6));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const nitroMessage = () => Uint8Array.from(Buffer.from(fixture.nitroModeB.message, 'hex'));
const [PAYER, A, B, P] = [11, 12, 13, 14].map((n) => addressOf(filled(n))) as [
  Address,
  Address,
  Address,
  Address,
];

/** Encode a legacy message with Kit and decode it through the kit's validating decoder. */
function legacy(
  header: [number, number, number],
  keys: Address[],
  instructions: { program: number; accounts: number[]; data?: number[] }[],
) {
  const compiled: Parameters<ReturnType<typeof getCompiledTransactionMessageEncoder>['encode']>[0] = {
    version: 'legacy',
    header: {
      numSignerAccounts: header[0],
      numReadonlySignerAccounts: header[1],
      numReadonlyNonSignerAccounts: header[2],
    },
    staticAccounts: keys,
    lifetimeToken: BLOCKHASH,
    instructions: instructions.map((ix) => ({
      programAddressIndex: ix.program,
      accountIndices: ix.accounts,
      data: Uint8Array.from(ix.data ?? [1]),
    })),
  };
  return Uint8Array.from(getCompiledTransactionMessageEncoder().encode(compiled));
}

test('action hash and commitment match upstream V3 vectors', () => {
  const metas = [10, 20].map((n) => ({ address: addressOf(filled(n)), isSigner: false, isWritable: false }));
  const action = hashAction(
    Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    metas,
    Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd),
  );
  assert.equal(hex(action), fixture.hashes.actionHash);
  assert.equal(
    hex(computeCommitment(filled(0x42), action, addressOf(filled(30)))),
    fixture.hashes.commitment,
  );
  assert.throws(() => computeCommitment(filled(1, 31), action, PID), RangeError);
});

test('upstream Nitro Mode B transaction: committed hash matches the next instruction', () => {
  const message = decodeMessage(nitroMessage());
  assert.equal(hex(hashCompiledAction(message, 1)), fixture.hashes.compiled);
  const r = inspectMessage(message, PID);
  assert.deepEqual(
    r.verifierInstructions.map((v) => [v.index, v.mode, v.actionHash]),
    [[0, 'B', fixture.hashes.compiled]],
  );
  assert.deepEqual(
    [r.modeB[0]?.actionHashMatches, r.modeB[0]?.instructionWellFormed, r.modeB[0]?.consumerIndex],
    [true, true, 1],
  );
  assert.deepEqual(inspectMessage(message, addressOf(filled(77))).verifierInstructions, []); // another verifier id finds nothing
});

test('changing the consumer data breaks the commitment', () => {
  const decoded = getCompiledTransactionMessageDecoder().decode(nitroMessage());
  assert.ok(decoded.version === 'legacy');
  const [verifier, consumer] = decoded.instructions;
  assert.ok(verifier && consumer);
  const changed = { ...decoded, instructions: [verifier, { ...consumer, data: Uint8Array.of(1, 2, 4) }] };
  const message = decodeMessage(Uint8Array.from(getCompiledTransactionMessageEncoder().encode(changed)));
  assert.equal(inspectMessage(message, PID).modeB[0]?.actionHashMatches, false);
});

test('effective privileges: writability, program-id demotion, duplicates and reserved accounts', () => {
  // keys: payer (writable signer), A and B (writable), P (read-only program).
  const keys = [PAYER, A, B, P];
  const hash = (header: [number, number, number], ixs: { program: number; accounts: number[] }[], k = keys) =>
    hex(hashCompiledAction(decodeMessage(legacy(header, k, ixs)), ixs.length - 1));
  const meta = (address: Address, isSigner: boolean, isWritable: boolean) => ({
    address,
    isSigner,
    isWritable,
  });

  // Duplicates are kept in order, each with its own meta.
  assert.equal(
    hash([1, 0, 1], [{ program: 3, accounts: [1, 0, 1] }]),
    hex(
      hashAction(
        new Uint8Array(),
        [meta(A, false, true), meta(PAYER, true, true), meta(A, false, true)],
        Uint8Array.of(1),
      ),
    ),
  );
  // Demoting A to read-only through the header changes the hash.
  assert.notEqual(
    hash([1, 0, 1], [{ program: 3, accounts: [1] }]),
    hash([1, 0, 2], [{ program: 3, accounts: [2] }], [PAYER, B, A, P]),
  );
  // A is also a program id in this message, so its requested write is demoted...
  assert.equal(
    hash(
      [1, 0, 1],
      [
        { program: 1, accounts: [] },
        { program: 3, accounts: [1] },
      ],
    ),
    hex(hashAction(new Uint8Array(), [meta(A, false, false)], Uint8Array.of(1))),
  );
  // ...unless the upgradeable loader is present, as upstream (and the runtime) specify.
  const loader = 'BPFLoaderUpgradeab1e11111111111111111111111' as Address;
  assert.equal(
    hash(
      [1, 0, 2],
      [
        { program: 1, accounts: [] },
        { program: 2, accounts: [1] },
      ],
      [PAYER, A, P, loader],
    ),
    hex(hashAction(new Uint8Array(), [meta(A, false, true)], Uint8Array.of(1))),
  );
  // A requested write to a reserved account is an error, not a silent demotion.
  const clock = 'SysvarC1ock11111111111111111111111111111111' as Address;
  assert.throws(
    () => hash([1, 0, 1], [{ program: 3, accounts: [1] }], [PAYER, clock, B, P]),
    /writable reserved account/,
  );
});

test('malformed and unsupported messages are refused explicitly', () => {
  assert.throws(
    () => decodeMessage(legacy([1, 0, 1], [PAYER, A, P], [{ program: 5, accounts: [] }])),
    /program index out of range/,
  );
  assert.throws(
    () => decodeMessage(legacy([1, 0, 1], [PAYER, A, P], [{ program: 2, accounts: [9] }])),
    /account index out of range/,
  );
  assert.throws(
    () => decodeMessage(legacy([1, 1, 1], [PAYER, A, P], [{ program: 2, accounts: [] }])),
    /invalid header/,
  ); // no writable fee payer
  assert.throws(
    () => decodeMessage(legacy([1, 0, 1], [PAYER, A, A], [{ program: 2, accounts: [] }])),
    /duplicate static account/,
  );

  const base: CompiledMessage = {
    version: 0,
    header: { numSignerAccounts: 1, numReadonlySignerAccounts: 0, numReadonlyNonSignerAccounts: 1 },
    staticAccounts: [PAYER, PID, P],
    lookupAccountCount: 0,
    instructions: [
      {
        programIndex: 1,
        accountIndices: [],
        data: Uint8Array.of(0x6b, 0x4c, 0xb2, 0xa9, 0xd7, 0x92, 0x17, 0x5f, 1, ...filled(0xcd, 40)),
      },
      { programIndex: 2, accountIndices: [0, 3], data: Uint8Array.of(1) },
    ],
  };
  // Upstream's hash_compiled_action and its signing sidecar refuse lookup tables; so does this kit.
  const lut = inspectMessage({ ...base, lookupAccountCount: 1 }, PID).modeB[0];
  assert.deepEqual([lut?.actionHashMatches, lut?.recomputedActionHash], [false, null]);
  assert.match(lut?.note ?? '', /unsupported: unresolved address lookup tables/);
  // A hand-built message is re-validated, not trusted.
  assert.throws(
    () =>
      hashCompiledAction(
        { ...base, instructions: [{ programIndex: 9, accountIndices: [], data: new Uint8Array() }] },
        0,
      ),
    /malformed/,
  );
  assert.throws(
    () =>
      inspectMessage({
        ...base,
        instructions: [{ programIndex: 9, accountIndices: [], data: new Uint8Array() }],
      }),
    /program index out of range/,
  );
});

/** AMD Mode B verifier instruction committing to `actionHash` and naming `consumer`, with a report of `reportLength` bytes. */
function amdModeB(actionHash: Uint8Array, consumer: Address, reportLength: number): number[] {
  const data = new Uint8Array(80 + reportLength);
  data.set([209, 4, 10, 239, 3, 142, 223, 250]);
  data.set(actionHash, 16);
  data.set(getAddressEncoder().encode(consumer), 48);
  return [...data];
}

test('AMD Mode B: fields decoded; a matching hash in a malformed instruction is still malformed', () => {
  const data = new Uint8Array(80 + 1184 + 1);
  data.set([209, 4, 10, 239, 3, 142, 223, 250]);
  data.set(filled(0xab), 16);
  data.set(filled(5), 48);
  data.set(filled(7), 80 + 0x50);
  data.set(filled(9, 48), 80 + 0x90);
  const v = decodeVerifierInstruction(0, data);
  assert.deepEqual(
    [v.mode, v.actionHash, v.consumerProgram, v.reportSigner, v.reportMeasurement, v.malformed],
    ['B', 'ab'.repeat(32), addressOf(filled(5)), addressOf(filled(7)), '09'.repeat(48), undefined],
  );
  assert.equal(decodeVerifierInstruction(0, data.subarray(0, 40)).malformed, 'too short');
  assert.equal(
    decodeVerifierInstruction(0, Uint8Array.of(1, 2, 3)).malformed,
    'shorter than a discriminator',
  );
  assert.equal(
    decodeVerifierInstruction(0, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)).name,
    'unrecognised verifier instruction',
  );

  // Build a message whose truncated AMD instruction commits to the correct hash of the next instruction.
  const keys = [PAYER, PID, P];
  const consumer = { program: 2, accounts: [0] };
  const placeholder = decodeMessage(
    legacy([1, 0, 2], keys, [{ program: 1, accounts: [], data: amdModeB(filled(0), P, 10) }, consumer]),
  );
  const committed = hashCompiledAction(placeholder, 1);
  const message = decodeMessage(
    legacy([1, 0, 2], keys, [{ program: 1, accounts: [], data: amdModeB(committed, P, 10) }, consumer]),
  );
  const pair = inspectMessage(message, PID).modeB[0];
  assert.deepEqual(
    [pair?.actionHashMatches, pair?.instructionWellFormed, pair?.consumerProgramMatches],
    [true, false, true],
  );
});

// Upstream's wire vector is unsigned (an all-zero signature, which Kit reads as absent),
// so give it a synthetic signature for the RPC tests. Not a valid signature; nothing here checks it.
const FAKE_SIGNATURE = filled(7, 64);
const wire = () => Uint8Array.from([1, ...FAKE_SIGNATURE, ...nitroMessage()]);
const SIG = getBase58Decoder().decode(FAKE_SIGNATURE);
const OTHER_SIG = '5xK9mF3jQWXbT8h2Ndi4LVfVYzc3eeK6dNJj4tKD5vhqRq5aG3JYtJUTBrGxXjmVprJ8x2WgvNHKf9m6cLZmYQe1';

function txRpc(meta: unknown, transaction = wire()) {
  return fakeRpc({
    getTransaction: () =>
      meta === undefined
        ? null
        : { slot: 9n, blockTime: 1_700_000_000n, meta, transaction: b64(transaction), version: 'legacy' },
  });
}

test('inspection keeps success, failure, absence and commitment separate', async () => {
  // The synthetic wire transaction carries upstream's message unchanged.
  assert.deepEqual(Uint8Array.from(Buffer.from(fixture.nitroModeB.wire, 'hex')).subarray(65), nitroMessage());
  const ok = await inspectTransaction(txRpc({ err: null }), SIG, { verifierProgramId: PID });
  assert.deepEqual(
    [ok.found, ok.succeeded, ok.error, ok.commitment, ok.modeB[0]?.actionHashMatches],
    [true, true, null, 'finalized', true],
  );
  // A failed transaction can still carry a matching hash: the two facts are reported separately.
  const failed = await inspectTransaction(txRpc({ err: { InstructionError: [0, { Custom: 2n }] } }), SIG, {
    verifierProgramId: PID,
    commitment: 'confirmed',
  });
  assert.deepEqual(
    [failed.succeeded, failed.modeB[0]?.actionHashMatches, failed.commitment],
    [false, true, 'confirmed'],
  );
  assert.match(failed.error ?? '', /Custom/);
  const missing = await inspectTransaction(txRpc(undefined), SIG, { verifierProgramId: PID });
  assert.deepEqual([missing.found, missing.succeeded], [false, false]);
  await assert.rejects(inspectTransaction(txRpc({ err: null }), 'not-a-signature'), TypeError);
  await assert.rejects(
    inspectTransaction(txRpc({ err: null }), OTHER_SIG, { verifierProgramId: PID }),
    /different transaction/,
  );
  await assert.rejects(
    inspectTransaction(
      fakeRpc({
        getTransaction: () => {
          throw new Error('rpc down');
        },
      }),
      SIG,
    ),
  );
});

test('Mode B commitments are identical for legacy, v0 and v1 compilations of the upstream vector', () => {
  // Upstream's hash_compiled_action takes any versioned message: the digest covers the
  // consumer's ordered account metas and data, not the message format.
  const decompiled = decompileTransactionMessage(
    getCompiledTransactionMessageDecoder().decode(nitroMessage()),
  );
  for (const version of [0, 1] as const) {
    const rebuilt = pipe(
      createTransactionMessage({ version }),
      (message) => setTransactionMessageFeePayer(decompiled.feePayer.address, message),
      (message) =>
        setTransactionMessageLifetimeUsingBlockhash(
          { blockhash: BLOCKHASH, lastValidBlockHeight: 1n },
          message,
        ),
      (message) => appendTransactionMessageInstructions(decompiled.instructions, message),
    );
    const message = decodeMessage(
      Uint8Array.from(getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(rebuilt))),
    );
    assert.equal(message.version, version);
    assert.equal(hex(hashCompiledAction(message, 1)), fixture.hashes.compiled, `v${version}`);
    assert.equal(inspectMessage(message, PID).modeB[0]?.actionHashMatches, true, `v${version}`);
  }
});

test('verifier instruction names follow upstream discriminator constants', () => {
  // Byte arrays from programs/solana-confidential-compute-verifier/src/payload.rs at 53e4e42.
  const nameOf = (discriminator: number[]) =>
    decodeVerifierInstruction(0, Uint8Array.from([...discriminator, 0])).name;
  assert.match(nameOf([70, 183, 171, 140, 168, 137, 54, 149]), /issue_tdx_challenge/);
  assert.match(nameOf([210, 155, 95, 37, 125, 174, 77, 73]), /verify_tdx_qe_report/);
  assert.match(nameOf([173, 239, 124, 214, 245, 185, 23, 137]), /verify_tdx_quote/);
  assert.match(nameOf([228, 65, 209, 71, 242, 135, 131, 17]), /register_vcek/);
  assert.match(nameOf([133, 48, 83, 164, 186, 133, 18, 227]), /close_attested_signer/);
  assert.match(nameOf([29, 255, 42, 68, 101, 76, 161, 110]), /close_stale_nonce/);
});

test('compiled message round trip is byte-identical', () => {
  // Guards the decoder used above against silently normalising the message.
  const decoded = getCompiledTransactionMessageDecoder().decode(nitroMessage());
  assert.equal(
    hex(Uint8Array.from(getCompiledTransactionMessageEncoder().encode(decoded))),
    fixture.nitroModeB.message,
  );
});
