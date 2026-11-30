// Offline: ordinary Ed25519 signing, keypair loading, and transfer construction/signing
// without submission. Keys are generated per test; none is hardware-backed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddressDecoder, getTransactionDecoder } from '@solana/kit';
import { buildSolTransfer, generateDevKey, loadKeypairFile, signMessage, signTransfer, verifyMessage } from '../src/solana/signer.ts';
import { fakeRpc } from './helpers.ts';

const bytes = (s: string) => new TextEncoder().encode(s);

test('signature verifies only for the exact bytes and the signing key', async () => {
  const key = await generateDevKey();
  const other = await generateDevKey();
  const message = bytes('{"tool":"get_sol_balance"}');
  const signature = await signMessage(key, message);
  assert.equal(await verifyMessage(key.address, message, signature), true);
  assert.equal(await verifyMessage(key.address, bytes('{"tool":"get_sol_balance" }'), signature), false);
  assert.equal(await verifyMessage(other.address, message, signature), false);
  const flipped = Uint8Array.from(signature);
  flipped[0] = (flipped[0] ?? 0) ^ 1;
  assert.equal(await verifyMessage(key.address, message, flipped), false);
  assert.equal(await verifyMessage(key.address, message, signature.subarray(0, 63)), false);
  await assert.rejects(verifyMessage('1'.repeat(31), message, signature), TypeError);
});

test('loads a solana-keygen JSON keypair and rejects malformed files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-key-'));
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const secret = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify([...secret, ...pub]));
    assert.equal((await loadKeypairFile(good)).address, getAddressDecoder().decode(pub));
    for (const [name, content] of [['short', [...secret]], ['range', [...secret, ...pub].map((b, i) => (i === 0 ? 256 : b))], ['object', { secret: [] }]] as const) {
      const p = join(dir, `${name}.json`);
      writeFileSync(p, JSON.stringify(content));
      await assert.rejects(loadKeypairFile(p));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transfer is constructed and signed without being sent', async () => {
  const calls: { method: string; params: unknown[] }[] = [];
  const rpc = fakeRpc({ getLatestBlockhash: () => ({ context: { slot: 1n }, value: { blockhash: '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi', lastValidBlockHeight: 100n } }) }, calls);
  const from = await generateDevKey();
  const to = (await generateDevKey()).address;
  const signed = await signTransfer(await buildSolTransfer(rpc, from, to, 5000n));
  assert.deepEqual(calls.map((c) => c.method), ['getLatestBlockhash']);
  const { messageBytes } = getTransactionDecoder().decode(Buffer.from(signed.wireBase64, 'base64'));
  const sig = signed.transaction.signatures[from.address];
  assert.ok(sig);
  assert.equal(await verifyMessage(from.address, Uint8Array.from(messageBytes), sig), true);
  await assert.rejects(buildSolTransfer(rpc, from, to, 0n), RangeError);
  await assert.rejects(buildSolTransfer(rpc, from, '1'.repeat(33), 1n), TypeError);
});
