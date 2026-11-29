import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign } from 'node:crypto';
import { ACCOUNT_SIZE, checkAttestedSigner, parseAttestedSigner, verifyEd25519 } from '../examples/attestation/verify.ts';
import { parseBalanceArgs } from '../examples/tool-calling/tools.ts';

const wallet = '11111111111111111111111111111111';

test('accepts a single base58 address argument', () => {
  assert.equal(parseBalanceArgs({ address: wallet }), wallet);
});

test('rejects malformed argument objects', () => {
  for (const input of [null, [], '', {}, { address: 42 }, { address: wallet, rpc: 'other' }, { address: '0'.repeat(32) }, { address: '1'.repeat(45) }, { address: 'x' }]) {
    assert.throws(() => parseBalanceArgs(input));
  }
});

test('rejects inherited address properties', () => {
  const input = Object.create({ address: wallet }) as Record<string, unknown>;
  input.extra = true;
  assert.throws(() => parseBalanceArgs(input));
});

test('attestation sign fails closed (needs confidential VM)', () => {
  const path = fileURLToPath(new URL('../examples/attestation/sign.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--experimental-strip-types', path], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unavailable/i);
  assert.equal(result.stdout, '');
});

test('verify exits non-zero without evidence or trust anchors', () => {
  const path = fileURLToPath(new URL('../examples/attestation/verify.ts', import.meta.url));
  const env = { PATH: process.env.PATH ?? '' };
  for (const args of [[], ['missing.json']]) {
    const result = spawnSync(process.execPath, ['--experimental-strip-types', path, ...args], { encoding: 'utf8', timeout: 10_000, env });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
  }
});

// Logic tests use synthetic bytes and a local key. They test the checker only;
// they are NOT attestations and say nothing about hardware.
function record(over: Partial<{ signer: Uint8Array; platform: number; m: number; slot: bigint; unix: bigint; disc: number }> = {}) {
  const d = new Uint8Array(ACCOUNT_SIZE);
  d.set([43, 255, 114, 40, 233, 28, 127, 238]);
  d[0] = over.disc ?? 43;
  d.set(over.signer ?? new Uint8Array(32).fill(7), 8);
  d[40] = over.platform ?? 1;
  d.fill(over.m ?? 9, 41, 89);
  const v = new DataView(d.buffer);
  v.setBigUint64(137, over.slot ?? 1000n, true);
  v.setBigInt64(146, over.unix ?? 2000n, true);
  return d;
}
const want = { signer: new Uint8Array(32).fill(7), platform: 1, measurement: new Uint8Array(48).fill(9) };
const now = { slot: 500n, unix: 1000n };

test('accepts a matching, unexpired record', () => {
  checkAttestedSigner(parseAttestedSigner(record()), want, now);
});

test('rejects wrong layout, signer, platform, measurement and expiry', () => {
  assert.throws(() => parseAttestedSigner(record().slice(1)));
  assert.throws(() => parseAttestedSigner(record({ disc: 0 })));
  const bad = [
    record({ signer: new Uint8Array(32).fill(8) }), record({ platform: 2 }), record({ m: 1 }),
    record({ slot: 499n }), record({ unix: 1000n }), record({ unix: 0n }),
  ];
  for (const r of bad) assert.throws(() => checkAttestedSigner(parseAttestedSigner(r), want, now));
});

test('verifies Ed25519 over exact bytes and rejects tampering', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const msg = Buffer.from('Hello ComputeWorks');
  const sig = sign(null, msg, privateKey);
  assert.equal(verifyEd25519(msg, sig, raw), true);
  assert.equal(verifyEd25519(Buffer.from('hello ComputeWorks'), sig, raw), false);
  assert.equal(verifyEd25519(msg, sig.subarray(1), raw), false);
});
