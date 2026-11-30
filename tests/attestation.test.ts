// Offline: Mode A signer records. Upstream vectors come from
// tests/fixtures/upstream-wire-compat.json (synthetic upstream test data). Other records
// here are synthetic bytes. None of this is a hardware attestation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type Address } from '@solana/kit';
import {
  decodeAttestedSigner, inspectRecord, inspectSignerRecord, signerRecordAddress, verifyTrustedSigner, ACCOUNT_SIZE, VERIFIER_PROGRAM_ID,
} from '../src/attestation/accounts.ts';
import { account, addressOf, clockBytes, fakeRpc, filled } from './helpers.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/upstream-wire-compat.json', import.meta.url), 'utf8'));
const PID = addressOf(filled(6));

/** The same bytes upstream's wire-compat test decodes. */
function upstreamRecord(): Uint8Array {
  const a = Buffer.alloc(ACCOUNT_SIZE);
  Buffer.from([43, 255, 114, 40, 233, 28, 127, 238]).copy(a);
  a.fill(1, 8, 40); a[40] = 2; a.fill(3, 41, 89); a.fill(4, 89, 121);
  a.writeBigUInt64LE(5n, 121); a.writeBigUInt64LE(6n, 129); a.writeBigUInt64LE(7n, 137); a[145] = 8; a.writeBigInt64LE(9n, 146);
  return a;
}

test('decoder matches upstream SDK vector field by field', () => {
  const r = decodeAttestedSigner(upstreamRecord());
  const p = fixture.parsed;
  assert.equal(r.signer, addressOf(Buffer.from(p.signerPubkey, 'hex')));
  assert.deepEqual([r.platform, r.measurement, r.chipIdHash, String(r.tcbVersion), String(r.registeredSlot), String(r.expiresSlot), r.bump, String(r.expiresUnix)],
    [p.enclaveType, p.measurement, p.chipIdHash, p.tcbVersion, p.registeredSlot, p.expiresSlot, p.bump, p.expiresUnixTimestamp]);
});

test('unsupported layouts are rejected', () => {
  assert.throws(() => decodeAttestedSigner(new Uint8Array(153)), /unsupported layout/);
  assert.throws(() => decodeAttestedSigner(new Uint8Array(155)), /unsupported layout/);
  assert.throws(() => decodeAttestedSigner(new Uint8Array(154)), /discriminator/);
});

test('PDA derivation matches upstream vectors (default program and 64 signers)', async () => {
  const [addr, bump] = await signerRecordAddress(addressOf(filled(2)));
  assert.deepEqual([addr, bump], fixture.signerPdaDefault);
  assert.deepEqual(await signerRecordAddress(addressOf(filled(2)), PID), fixture.signerPdaPid);
  for (let i = 0; i < 64; i++) {
    const s = addressOf(Uint8Array.from({ length: 32 }, (_, j) => (i * 7 + j * 13 + 1) & 0xff));
    assert.deepEqual(await signerRecordAddress(s, PID), fixture.signerPdaMany[i]);
  }
});

const SIGNER = addressOf(filled(7));
const MEASUREMENT = '09'.repeat(48);

function record(o: { signer?: Uint8Array; platform?: number; m?: number; slot?: bigint; unix?: bigint; bump?: number } = {}): Uint8Array {
  const d = new Uint8Array(ACCOUNT_SIZE);
  d.set([43, 255, 114, 40, 233, 28, 127, 238]);
  d.set(o.signer ?? filled(7), 8);
  d[40] = o.platform ?? 1;
  d.fill(o.m ?? 9, 41, 89);
  const v = new DataView(d.buffer);
  v.setBigUint64(129, 100n, true);
  v.setBigUint64(137, o.slot ?? 1000n, true);
  d[145] = o.bump ?? 254;
  v.setBigInt64(146, o.unix ?? 2000n, true);
  return d;
}

function inspect(data: Uint8Array | null, clock = { slot: 500n, unixTimestamp: 1000n }, owner: Address = VERIFIER_PROGRAM_ID, bump = 254) {
  return inspectRecord(SIGNER, VERIFIER_PROGRAM_ID, addressOf(filled(8)), bump, data ? { owner, data } : null, clock, clock.slot);
}
const trust = (i: ReturnType<typeof inspect>, platform = 'amd-sev-snp', measurement = MEASUREMENT) => verifyTrustedSigner(i, { platform, measurement });

test('a matching, live record is a trusted active identity', () => {
  const i = inspect(record());
  assert.ok(i.checks.every((c) => c.ok));
  assert.deepEqual(trust(i), { verified: true, failures: [] });
});

test('upstream validity vector: slot expiry inclusive, unix expiry exclusive', () => {
  const at = (slot: bigint, unix: bigint) => inspect(record({ slot: 7n, unix: 9n }), { slot, unixTimestamp: unix }).state?.active;
  assert.deepEqual([at(7n, 8n), at(8n, 8n), at(7n, 9n)], fixture.valid);
  assert.equal(at(7n, -1n), false);
});

test('explicit revocation (expires_slot == 0) is rejected even at slot 0', () => {
  const i = inspect(record({ slot: 0n }), { slot: 0n, unixTimestamp: 1n });
  assert.equal(i.state?.revoked, true);
  assert.equal(i.state?.active, false);
  assert.match(trust(i).failures.join(), /revoked/);
});

test('records that only inspect are never trusted', () => {
  const cases: [string, ReturnType<typeof inspect>, RegExp][] = [
    ['missing', inspect(null), /record exists/],
    ['wrong owner', inspect(record(), undefined, addressOf(filled(9))), /owner/],
    ['wrong layout', inspect(new Uint8Array(155)), /layout/],
    ['other signer', inspect(record({ signer: filled(3) })), /names this signer/],
    ['non-canonical bump', inspect(record({ bump: 200 })), /canonical PDA bump/],
    ['measurement', inspect(record({ m: 1 })), /measurement does not match/],
    ['NVIDIA record', inspect(record({ platform: 4 })), /platform 4/],
    ['slot expired', inspect(record(), { slot: 1001n, unixTimestamp: 1000n }), /expired at slot/],
    ['unix expired', inspect(record(), { slot: 500n, unixTimestamp: 2000n }), /expired at unix/],
  ];
  for (const [name, i, pattern] of cases) {
    const result = trust(i);
    assert.equal(result.verified, false, name);
    assert.match(result.failures.join('; '), pattern, name);
  }
  assert.match(trust(inspect(record({ platform: 3 })), 'gcp-confidential-space').failures.join(), /expected platform must be one of/);
  assert.match(trust(inspect(record()), 'amd-sev-snp', 'zz').failures.join(), /96 hex/);
});

test('record and clock come from one finalized getMultipleAccounts call', async () => {
  const calls: { method: string; params: unknown[] }[] = [];
  const [pda, bump] = await signerRecordAddress(SIGNER);
  const rpc = fakeRpc({ getMultipleAccounts: () => ({ context: { slot: 500n }, value: [account(VERIFIER_PROGRAM_ID, record({ bump })), account('Sysvar1111111111111111111111111111111111111', clockBytes(500n, 1000n))] }) }, calls);
  const i = await inspectSignerRecord(rpc, SIGNER);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.params[0], [pda, 'SysvarC1ock11111111111111111111111111111111']);
  // Kit omits commitment when it is 'finalized', the RPC server default.
  assert.equal((calls[0]?.params[1] as { commitment?: string }).commitment ?? 'finalized', 'finalized');
  assert.equal(trust(i).verified, true);
});
