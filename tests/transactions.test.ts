// Offline: Mode B action commitments and transaction inspection. The Nitro Mode B
// message is upstream's SDK test vector (synthetic keys, no real hardware document).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { getCompiledTransactionMessageDecoder, getCompiledTransactionMessageEncoder } from '@solana/kit';
import {
  computeCommitment, decodeMessage, decodeVerifierInstruction, hashAction, hashCompiledAction, inspectMessage, inspectTransaction,
} from '../src/attestation/transactions.ts';
import { addressOf, b64, fakeRpc, filled } from './helpers.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/upstream-wire-compat.json', import.meta.url), 'utf8'));
const PID = addressOf(filled(6));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const nitroMessage = () => Uint8Array.from(Buffer.from(fixture.nitroModeB.message, 'hex'));

test('action hash and commitment match upstream V3 vectors', () => {
  const metas = [10, 20].map((n) => ({ address: addressOf(filled(n)), isSigner: false, isWritable: false }));
  const action = hashAction(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), metas, Uint8Array.of(0xaa, 0xbb, 0xcc, 0xdd));
  assert.equal(hex(action), fixture.hashes.actionHash);
  assert.equal(hex(computeCommitment(filled(0x42), action, addressOf(filled(30)))), fixture.hashes.commitment);
});

test('upstream Nitro Mode B transaction: committed hash matches the next instruction', () => {
  const message = decodeMessage(nitroMessage());
  assert.equal(hex(hashCompiledAction(message, 1)), fixture.hashes.compiled);
  const r = inspectMessage(message, PID);
  assert.deepEqual(r.verifierInstructions.map((v) => [v.index, v.mode, v.actionHash]), [[0, 'B', fixture.hashes.compiled]]);
  assert.equal(r.modeB[0]?.actionHashMatches, true);
  assert.equal(r.modeB[0]?.consumerIndex, 1);
});

test('changing the consumer data or its privileges breaks the commitment', () => {
  const decoded = getCompiledTransactionMessageDecoder().decode(nitroMessage());
  assert.ok(decoded.version === 'legacy');
  const reencode = (m: typeof decoded) => decodeMessage(Uint8Array.from(getCompiledTransactionMessageEncoder().encode(m)));
  const [verifier, consumer] = decoded.instructions;
  assert.ok(verifier && consumer);
  const changedData = { ...decoded, instructions: [verifier, { ...consumer, data: Uint8Array.of(1, 2, 4) }] };
  assert.equal(inspectMessage(reencode(changedData), PID).modeB[0]?.actionHashMatches, false);
  // Mark the payer read-only: the consumer's account loses write privilege.
  const demoted = { ...decoded, header: { ...decoded.header, numReadonlySignerAccounts: 1 } };
  assert.equal(inspectMessage(reencode(demoted), PID).modeB[0]?.actionHashMatches, false);
  // A different verifier program id finds nothing.
  assert.deepEqual(inspectMessage(reencode(decoded), addressOf(filled(77))).verifierInstructions, []);
});

test('AMD Mode B fields: action hash, named consumer program and report claims', () => {
  const data = new Uint8Array(80 + 1184 + 1);
  data.set([209, 4, 10, 239, 3, 142, 223, 250]);
  data.set(filled(0xab), 16);
  data.set(filled(5), 48);
  data.set(filled(7), 80 + 0x50);
  data.set(filled(9, 48), 80 + 0x90);
  const v = decodeVerifierInstruction(0, data);
  assert.deepEqual([v.mode, v.actionHash, v.consumerProgram, v.reportSigner, v.reportMeasurement],
    ['B', 'ab'.repeat(32), addressOf(filled(5)), addressOf(filled(7)), '09'.repeat(48)]);
  assert.equal(decodeVerifierInstruction(0, data.subarray(0, 40)).malformed, 'too short');
  assert.equal(decodeVerifierInstruction(0, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)).name, 'unrecognised verifier instruction');
});

const SIG = '5xK9mF3jQWXbT8h2Ndi4LVfVYzc3eeK6dNJj4tKD5vhqRq5aG3JYtJUTBrGxXjmVprJ8x2WgvNHKf9m6cLZmYQe1';

function txRpc(meta: unknown) {
  const wire = Uint8Array.from(Buffer.from(fixture.nitroModeB.wire, 'hex'));
  return fakeRpc({ getTransaction: () => (meta === undefined ? null : { slot: 9n, blockTime: 1_700_000_000n, meta, transaction: b64(wire), version: 'legacy' }) });
}

test('inspection reports success, failure and absence separately', async () => {
  const ok = await inspectTransaction(txRpc({ err: null }), SIG, PID);
  assert.deepEqual([ok.found, ok.succeeded, ok.error, ok.modeB[0]?.actionHashMatches], [true, true, null, true]);
  const failed = await inspectTransaction(txRpc({ err: { InstructionError: [0, { Custom: 2 }] } }), SIG, PID);
  assert.equal(failed.succeeded, false);
  assert.match(failed.error ?? '', /Custom/);
  const missing = await inspectTransaction(txRpc(undefined), SIG, PID);
  assert.deepEqual([missing.found, missing.succeeded], [false, false]);
  await assert.rejects(inspectTransaction(txRpc({ err: null }), 'not-a-signature'), TypeError);
  const broken = fakeRpc({ getTransaction: () => { throw new Error('rpc down'); } });
  await assert.rejects(inspectTransaction(broken, SIG));
});

test('compiled message round trip is byte-identical', () => {
  // Guards the decoder used above against silently normalising the message.
  const decoded = getCompiledTransactionMessageDecoder().decode(nitroMessage());
  assert.equal(hex(Uint8Array.from(getCompiledTransactionMessageEncoder().encode(decoded))), fixture.nitroModeB.message);
});
