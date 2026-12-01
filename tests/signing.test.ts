// Offline: ordinary Ed25519 signing, keypair loading, and transaction build, sign,
// submit and confirm as separate steps. Keys are generated per test; none is hardware-backed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getAddressDecoder,
  getTransactionDecoder,
  signature as toSignature,
  type MessagePartialSigner,
} from '@solana/kit';
import {
  buildMemo,
  buildSolTransfer,
  confirmTransaction,
  generateDevKey,
  loadKeypairFile,
  signMessage,
  signTransaction,
  submitTransaction,
  verifyMessage,
} from '../solana/signer.ts';
import { decodeWireTransaction, PACKET_DATA_SIZE } from '../solana/message.ts';
import { BLOCKHASH, fakeRpc, type Call } from './helpers.ts';

const bytes = (s: string) => new TextEncoder().encode(s);
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
/** Memo v4, the program @solana-program/memo 0.16.0 targets. */
const MEMO_PROGRAM = 'Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH';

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

test('message signing works through any Kit message signer, not only key pairs', async () => {
  const key = await generateDevKey();
  const external: MessagePartialSigner = { address: key.address, signMessages: (m) => key.signMessages(m) };
  const signature = await signMessage(external, bytes('hello'));
  assert.equal(await verifyMessage(key.address, bytes('hello'), signature), true);
  const silent: MessagePartialSigner = { address: key.address, signMessages: async (m) => m.map(() => ({})) };
  await assert.rejects(signMessage(silent, bytes('hello')), /no signature/);
});

test('keypair files: solana-keygen format, matching halves, nothing echoed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cw-key-'));
  const key = () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return {
      secret: [...privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)],
      pub: [...publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)],
    };
  };
  try {
    const a = key();
    const b = key();
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify([...a.secret, ...a.pub]));
    assert.equal((await loadKeypairFile(good)).address, getAddressDecoder().decode(Uint8Array.from(a.pub)));
    const cases: [string, string, RegExp][] = [
      ['short', JSON.stringify(a.secret), /64 bytes/],
      ['range', JSON.stringify([256, ...a.secret.slice(1), ...a.pub]), /64 bytes/],
      ['object', JSON.stringify({ secret: [] }), /64 bytes/],
      ['mismatched', JSON.stringify([...a.secret, ...b.pub]), /matching/],
      ['not-json', `SECRET-${a.secret.join(',')}`, /not valid JSON/],
      ['huge', JSON.stringify(Array(2000).fill(1)), /too large/],
    ];
    // A run of secret bytes, not one: a single byte such as 64 also occurs in the error text.
    const leaked = a.secret.slice(1, 5).join(',');
    for (const [name, content, pattern] of cases) {
      const p = join(dir, `${name}.json`);
      writeFileSync(p, content);
      await assert.rejects(
        loadKeypairFile(p),
        (e: Error) => pattern.test(e.message) && !e.message.includes('SECRET') && !e.message.includes(leaked),
        name,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const blockhashRpc = (calls: Call[], extra: Record<string, (p: unknown[]) => unknown> = {}) =>
  fakeRpc(
    {
      getLatestBlockhash: () => ({
        context: { slot: 1n },
        value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100n },
      }),
      ...extra,
    },
    calls,
  );

test('transfer is built and signed without being sent; amounts and recipients are validated', async () => {
  const calls: Call[] = [];
  const rpc = blockhashRpc(calls);
  const from = await generateDevKey();
  const to = (await generateDevKey()).address;
  const signed = await signTransaction(await buildSolTransfer(rpc, from, to, 5000n));
  assert.deepEqual(
    calls.map((c) => c.method),
    ['getLatestBlockhash'],
  ); // no implicit broadcast
  assert.equal(signed.lastValidBlockHeight, 100n);
  const { messageBytes, signatures } = getTransactionDecoder().decode(
    Buffer.from(signed.wireBase64, 'base64'),
  );
  const sig = signatures[from.address];
  assert.ok(sig);
  assert.equal(await verifyMessage(from.address, Uint8Array.from(messageBytes), sig), true);
  assert.ok((await buildSolTransfer(rpc, from, to, '5000')).instructions.length === 1);
  for (const bad of [0n, -1n, 2n ** 64n, 1.5, 5000]) {
    await assert.rejects(buildSolTransfer(rpc, from, to, bad as bigint), Error, String(bad));
  }
  await assert.rejects(buildSolTransfer(rpc, from, '1'.repeat(33), 1n), TypeError);
});

test('memo is built and signed without being sent: exact bytes, signed by the payer', async () => {
  const calls: Call[] = [];
  const rpc = blockhashRpc(calls);
  const key = await generateDevKey();
  const memo = 'record sha256:9f86d081 ✓';
  const signed = await signTransaction(await buildMemo(rpc, key, memo));
  assert.deepEqual(
    calls.map((c) => c.method),
    ['getLatestBlockhash'],
  ); // no implicit broadcast
  const { message, messageBytes, signatures } = decodeWireTransaction(
    Buffer.from(signed.wireBase64, 'base64'),
  );
  assert.equal(message.instructions.length, 1);
  const [instruction] = message.instructions;
  assert.ok(instruction);
  assert.equal(message.staticAccounts[instruction.programIndex], MEMO_PROGRAM);
  assert.equal(new TextDecoder().decode(instruction.data), memo);
  assert.deepEqual(
    instruction.accountIndices.map((index) => message.staticAccounts[index]),
    [key.address],
  );
  const sig = signatures[key.address];
  assert.ok(sig);
  assert.equal(await verifyMessage(key.address, messageBytes, sig), true);
});

test('memo limits count UTF-8 bytes; invalid text is refused before any RPC call', async () => {
  const key = await generateDevKey();
  const largest = 'é'.repeat(256); // 512 bytes
  const signed = await signTransaction(await buildMemo(blockhashRpc([]), key, largest));
  assert.ok(Buffer.from(signed.wireBase64, 'base64').length <= PACKET_DATA_SIZE);
  const calls: Call[] = [];
  const rpc = blockhashRpc(calls);
  const cases: [unknown, RegExp][] = [
    ['', /1 to 512/],
    [`${largest}a`, /1 to 512/],
    [String.fromCharCode(0xd800), /well-formed/], // a lone surrogate
    [42, /well-formed/],
    [undefined, /well-formed/],
    [new Uint8Array([1]), /well-formed/],
  ];
  for (const [memo, pattern] of cases) {
    await assert.rejects(buildMemo(rpc, key, memo), pattern, String(memo));
  }
  assert.equal(calls.length, 0);
});

test('submission: refuses mainnet by default, sends once, checks the returned signature', async () => {
  const from = await generateDevKey();
  const signed = await signTransaction(
    await buildSolTransfer(blockhashRpc([]), from, (await generateDevKey()).address, 1n),
  );
  const rpcOn = (genesis: string, send: () => unknown, calls: Call[]) =>
    fakeRpc({ getGenesisHash: () => genesis, sendTransaction: send }, calls);

  const mainnetCalls: Call[] = [];
  await assert.rejects(
    submitTransaction(
      rpcOn(MAINNET_GENESIS, () => signed.signature, mainnetCalls),
      signed,
    ),
    /mainnet/,
  );
  assert.deepEqual(
    mainnetCalls.map((c) => c.method),
    ['getGenesisHash'],
  );
  assert.equal(
    await submitTransaction(
      rpcOn(MAINNET_GENESIS, () => signed.signature, []),
      signed,
      { allowMainnet: true },
    ),
    signed.signature,
  );

  const calls: Call[] = [];
  assert.equal(
    await submitTransaction(
      rpcOn(DEVNET_GENESIS, () => signed.signature, calls),
      signed,
    ),
    signed.signature,
  );
  assert.deepEqual(
    calls.map((c) => c.method),
    ['getGenesisHash', 'sendTransaction'],
  );

  const failing: Call[] = [];
  await assert.rejects(
    submitTransaction(
      rpcOn(
        DEVNET_GENESIS,
        () => {
          throw new Error('blockhash not found');
        },
        failing,
      ),
      signed,
    ),
  );
  assert.equal(failing.filter((c) => c.method === 'sendTransaction').length, 1); // never retried
  await assert.rejects(
    submitTransaction(
      rpcOn(DEVNET_GENESIS, () => '1'.repeat(88), []),
      signed,
    ),
    /not the submitted transaction/,
  );
});

test('confirmation uses the signed lifetime and reports confirmed, failed, expired or unknown', async () => {
  const signed = {
    signature: toSignature(
      '5xK9mF3jQWXbT8h2Ndi4LVfVYzc3eeK6dNJj4tKD5vhqRq5aG3JYtJUTBrGxXjmVprJ8x2WgvNHKf9m6cLZmYQe1',
    ),
    lastValidBlockHeight: 100n,
  };
  const scripted = (statuses: unknown[], heights: bigint[], calls: Call[] = []) => {
    let i = 0;
    let j = 0;
    return fakeRpc(
      {
        getSignatureStatuses: () => ({
          context: { slot: 1n },
          value: [statuses[Math.min(i++, statuses.length - 1)]],
        }),
        getBlockHeight: () => heights[Math.min(j++, heights.length - 1)],
      },
      calls,
    );
  };
  const status = (confirmationStatus: string, err: unknown = null) => ({
    slot: 7n,
    confirmations: null,
    err,
    confirmationStatus,
  });
  const calls: Call[] = [];
  assert.deepEqual(
    await confirmTransaction(
      scripted([null, status('processed'), status('confirmed')], [90n], calls),
      signed,
      { pollIntervalMs: 1 },
    ),
    { status: 'confirmed', slot: '7' },
  );
  assert.ok(!calls.some((c) => c.method === 'getLatestBlockhash'));
  assert.deepEqual(
    await confirmTransaction(scripted([status('confirmed'), status('finalized')], [90n]), signed, {
      commitment: 'finalized',
      pollIntervalMs: 1,
    }),
    { status: 'finalized', slot: '7' },
  );
  const failed = await confirmTransaction(
    scripted([status('confirmed', { InstructionError: [0, { Custom: 1n }] })], [90n]),
    signed,
    { pollIntervalMs: 1 },
  );
  assert.equal(failed.status, 'failed');
  assert.deepEqual(await confirmTransaction(scripted([null], [100n, 101n]), signed, { pollIntervalMs: 1 }), {
    status: 'expired',
  });
  assert.equal(
    (await confirmTransaction(scripted([null], [50n]), signed, { pollIntervalMs: 5, timeoutMs: 30 })).status,
    'unknown',
  );
});
