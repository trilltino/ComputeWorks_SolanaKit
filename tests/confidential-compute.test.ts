// Offline Mode A signer-record tests using upstream vectors and synthetic bytes.
// Fixtures validate wire compatibility; they are not hardware attestations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Address } from '@solana/kit';
import {
  decodeAttestedSigner,
  inspectSignerRecord,
  inspectSignerSnapshot,
  signerRecordAddress,
  verifyTrustedSigner,
  ACCOUNT_SIZE,
  VERIFIER_PROGRAM_ID,
  type SignerInspection,
} from '../confidential-compute/accounts.ts';
import { account, addressOf, clockBytes, fakeRpc, filled, SYSVAR, type Call } from './helpers.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/upstream-wire-compat.json', import.meta.url), 'utf8'),
);
const PID = addressOf(filled(6));

function upstreamRecord(): Uint8Array {
  const a = Buffer.alloc(ACCOUNT_SIZE);
  Buffer.from([43, 255, 114, 40, 233, 28, 127, 238]).copy(a);
  a.fill(1, 8, 40);
  a[40] = 2;
  a.fill(3, 41, 89);
  a.fill(4, 89, 121);
  a.writeBigUInt64LE(5n, 121);
  a.writeBigUInt64LE(6n, 129);
  a.writeBigUInt64LE(7n, 137);
  a[145] = 8;
  a.writeBigInt64LE(9n, 146);
  return a;
}

test('decoder matches upstream SDK vector field by field', () => {
  const r = decodeAttestedSigner(upstreamRecord());
  const p = fixture.parsed;
  assert.equal(r.signer, addressOf(Buffer.from(p.signerPubkey, 'hex')));
  assert.deepEqual(
    [
      r.platform,
      r.measurement,
      r.chipIdHash,
      String(r.tcbVersion),
      String(r.registeredSlot),
      String(r.expiresSlot),
      r.bump,
      String(r.expiresUnix),
    ],
    [
      p.enclaveType,
      p.measurement,
      p.chipIdHash,
      p.tcbVersion,
      p.registeredSlot,
      p.expiresSlot,
      p.bump,
      p.expiresUnixTimestamp,
    ],
  );
});

test('a real devnet record passes every layout and address check but is never trusted', async () => {
  const saved = JSON.parse(
    readFileSync(new URL('./fixtures/devnet-signer-record.json', import.meta.url), 'utf8'),
  );
  const snapshotAccount = ({ owner, data }: { owner: Address; data: string }) => ({
    owner,
    data: Uint8Array.from(Buffer.from(data, 'base64')),
  });
  const inspection = await inspectSignerSnapshot({
    signer: saved.signer,
    verifierProgramId: saved.verifierProgramId,
    contextSlot: BigInt(saved.contextSlot),
    record: snapshotAccount(saved.record),
    clock: snapshotAccount(saved.clock),
  });
  assert.equal(inspection.recordAddress, saved.recordAddress);
  assert.deepEqual(
    inspection.checks.filter((check) => !check.ok),
    [],
  );
  assert.deepEqual([inspection.record?.platform, inspection.state?.active], [4, false]);
  const trust = await verifyTrustedSigner(inspection, {
    platform: 'gcp-confidential-space',
    measurement: inspection.record?.measurement ?? '',
  });
  assert.equal(trust.verified, false);
  assert.match(trust.failures.join(), /platform 4 \(nvidia-gpu\)/);
  assert.match(trust.failures.join(), /expired/);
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
const [, BUMP] = await signerRecordAddress(SIGNER);

function record(
  o: {
    signer?: Uint8Array;
    platform?: number;
    m?: number;
    measurement?: Uint8Array;
    registered?: bigint;
    slot?: bigint;
    unix?: bigint;
    bump?: number;
  } = {},
): Uint8Array {
  const data = new Uint8Array(ACCOUNT_SIZE);
  data.set([43, 255, 114, 40, 233, 28, 127, 238]);
  data.set(o.signer ?? filled(7), 8);
  data[40] = o.platform ?? 1;
  if (o.measurement) data.set(o.measurement, 41);
  else data.fill(o.m ?? 9, 41, 89);
  const view = new DataView(data.buffer);
  view.setBigUint64(129, o.registered ?? 100n, true);
  view.setBigUint64(137, o.slot ?? 1000n, true);
  data[145] = o.bump ?? BUMP;
  view.setBigInt64(146, o.unix ?? 2000n, true);
  return data;
}

interface Opts {
  clock?: { slot: bigint; unix: bigint };
  owner?: Address;
  programId?: Address;
  contextSlot?: bigint;
  clockOwner?: string;
}
function inspect(data: Uint8Array | null, o: Opts = {}) {
  const clock = o.clock ?? { slot: 500n, unix: 1000n };
  return inspectSignerSnapshot({
    signer: SIGNER,
    verifierProgramId: o.programId ?? VERIFIER_PROGRAM_ID,
    contextSlot: o.contextSlot ?? clock.slot,
    record: data ? { owner: o.owner ?? o.programId ?? VERIFIER_PROGRAM_ID, data } : null,
    clock: { owner: (o.clockOwner ?? SYSVAR) as Address, data: clockBytes(clock.slot, clock.unix) },
  });
}
const trust = async (
  i: SignerInspection | Promise<SignerInspection>,
  platform = 'amd-sev-snp',
  measurement = MEASUREMENT,
  programId?: string,
) =>
  verifyTrustedSigner(await i, {
    platform,
    measurement,
    ...(programId ? { verifierProgramId: programId } : {}),
  });

test('a matching, live record is a trusted active identity', async () => {
  const i = await inspect(record());
  assert.ok(i.checks.every((c) => c.ok));
  assert.equal(i.state?.active, true);
  assert.deepEqual(await trust(i), { verified: true, failures: [] });
});

test('upstream validity vector: slot expiry inclusive, unix expiry exclusive', async () => {
  const at = async (slot: bigint, unix: bigint) =>
    (await inspect(record({ registered: 1n, slot: 7n, unix: 9n }), { clock: { slot, unix } })).state?.active;
  assert.deepEqual([await at(7n, 8n), await at(8n, 8n), await at(7n, 9n)], fixture.valid);
  assert.equal(await at(7n, -1n), false);
});

test('explicit revocation (expires_slot == 0) is reported and never trusted', async () => {
  const i = await inspect(record({ slot: 0n, registered: 0n }), { clock: { slot: 0n, unix: 1n } });
  assert.ok(
    i.checks.every((c) => c.ok),
    'a revoked record is still structurally sound',
  );
  assert.deepEqual([i.state?.revoked, i.state?.active], [true, false]);
  assert.match((await trust(i)).failures.join(), /revoked/);
});

test('records that only inspect are never trusted', async () => {
  const cases: [string, Promise<SignerInspection>, RegExp][] = [
    ['missing', inspect(null), /record exists/],
    ['wrong owner', inspect(record(), { owner: addressOf(filled(9)) }), /owner/],
    ['wrong layout', inspect(new Uint8Array(155)), /layout/],
    ['invalid discriminator', inspect(new Uint8Array(154)), /discriminator/],
    ['other signer', inspect(record({ signer: filled(3) })), /names this signer/],
    ['non-canonical bump', inspect(record({ bump: (BUMP + 1) % 256 })), /canonical PDA bump/],
    ['measurement', inspect(record({ m: 1 })), /measurement does not match/],
    ['NVIDIA record', inspect(record({ platform: 4 })), /platform 4/],
    ['unknown platform', inspect(record({ platform: 9 })), /platform is known/],
    ['future registration', inspect(record({ registered: 501n })), /registration slot is consistent/],
    [
      'registered after expiry',
      inspect(record({ registered: 400n, slot: 300n })),
      /registration slot is consistent/,
    ],
    ['clock ahead of snapshot', inspect(record(), { contextSlot: 499n }), /snapshot is consistent/],
    ['slot expired', inspect(record(), { clock: { slot: 1001n, unix: 1000n } }), /expired at slot/],
    ['unix expired', inspect(record(), { clock: { slot: 500n, unix: 2000n } }), /expired at unix/],
  ];
  for (const [name, i, pattern] of cases) {
    const result = await trust(i);
    assert.equal(result.verified, false, name);
    assert.match(result.failures.join('; '), pattern, name);
  }
  // NVIDIA has no authenticated evidence path upstream, mock is not hardware, and names
  // inherited from Object.prototype are not platforms.
  for (const platform of ['nvidia-gpu', 'mock', 'toString']) {
    const failures = (await trust(inspect(record()), platform)).failures.join();
    assert.match(failures, /expected platform must be one of/, platform);
  }
  assert.match((await trust(inspect(record()), 'amd-sev-snp', 'zz')).failures.join(), /96 hex/);
  await assert.rejects(
    inspect(record(), { clockOwner: addressOf(filled(9)) }),
    /Clock sysvar account is malformed/,
  );
});

test('Confidential Space and TDX: a 32-byte digest is zero-padded exactly as the verifier stores it', async () => {
  // Upstream writes image_digest (GCP) or td_platform_digest (TDX) into bytes 0..32 and leaves 32..48 zero.
  const digest = 'ab'.repeat(32);
  const stored = Uint8Array.from([...Buffer.from(digest, 'hex'), ...new Uint8Array(16)]);
  const verified = { verified: true, failures: [] };
  for (const [platformId, platform] of [
    [3, 'gcp-confidential-space'],
    [5, 'intel-tdx'],
  ] as const) {
    const inspection = inspect(record({ platform: platformId, measurement: stored }));
    assert.deepEqual(await trust(inspection, platform, digest), verified, platform);
    assert.deepEqual(await trust(inspection, platform, `sha256:${digest.toUpperCase()}`), verified, platform);
    assert.deepEqual(
      await trust(inspection, platform, Buffer.from(stored).toString('hex')),
      verified,
      platform,
    );
    const other = (await trust(inspection, platform, 'cd'.repeat(32))).failures.join();
    assert.match(other, /measurement does not match/, platform);
  }
  // A short digest is not a valid expectation for platforms whose measurement is a full 48-byte value.
  assert.match((await trust(inspect(record()), 'amd-sev-snp', digest)).failures.join(), /96 hex/);
});

test('trust is bound to an independently configured verifier program', async () => {
  const [, bumpUnderPid] = await signerRecordAddress(SIGNER, PID);
  const other = await inspect(record({ bump: bumpUnderPid }), { programId: PID });
  assert.ok(
    other.checks.every((c) => c.ok),
    'structurally valid under its own program',
  );
  assert.match((await trust(other)).failures.join(), /not the trusted verifier/);
  assert.deepEqual(await trust(other, 'amd-sev-snp', MEASUREMENT, PID), { verified: true, failures: [] });
});

test('a caller-modified inspection cannot bypass the checks', async () => {
  const real = await inspect(record({ m: 1, slot: 10n }));
  const forged: SignerInspection = {
    ...real,
    checks: real.checks.map((c) => ({ ...c, ok: true })),
    state: { revoked: false, expiredBySlot: false, expiredByUnix: false, active: true },
    record: real.record ? { ...real.record, measurement: MEASUREMENT, expiresSlot: 10_000n } : null,
  };
  const result = await verifyTrustedSigner(forged, { platform: 'amd-sev-snp', measurement: MEASUREMENT });
  assert.equal(result.verified, false);
  assert.match(result.failures.join(), /measurement does not match/);
  assert.match(result.failures.join(), /expired at slot/);
});

test('record and clock come from one finalized getMultipleAccounts call', async () => {
  const calls: Call[] = [];
  const [pda] = await signerRecordAddress(SIGNER);
  const rpc = fakeRpc(
    {
      getMultipleAccounts: () => ({
        context: { slot: 500n },
        value: [account(VERIFIER_PROGRAM_ID, record()), account(SYSVAR, clockBytes(500n, 1000n))],
      }),
    },
    calls,
  );
  const i = await inspectSignerRecord(rpc, SIGNER);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.params[0], [pda, 'SysvarC1ock11111111111111111111111111111111']);
  // Kit omits commitment when it is 'finalized', the RPC server default.
  assert.equal((calls[0]?.params[1] as { commitment?: string }).commitment ?? 'finalized', 'finalized');
  assert.equal((await trust(i)).verified, true);
  const missingClock = fakeRpc({
    getMultipleAccounts: () => ({
      context: { slot: 500n },
      value: [account(VERIFIER_PROGRAM_ID, record()), null],
    }),
  });
  await assert.rejects(inspectSignerRecord(missingClock, SIGNER), /no Clock/);
});
