// Offline: validation, balances, cluster identity and RPC retries. RPC and HTTP are faked or served on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { address } from '@solana/kit';
import { getSolBalance, getTokenBalances, TOKEN_PROGRAMS } from '../solana/balances.ts';
import {
  decodeAccountData,
  createRpc,
  decodeBase64,
  deadlineSignal,
  formatUnits,
  getClusterIdentity,
  getClusterNetwork,
  parseAddress,
  parseAmount,
  decodeClock,
  readLimitedText,
  safeErrorMessage,
  SOLANA_NETWORKS,
  U64_MAX,
} from '../solana/rpc.ts';
import { clockBytes, delay, fakeRpc, rpcServer, SYSVAR, type Call } from './helpers.ts';

const WALLET = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';

test('addresses: decoded 32-byte length, not string length; non-strings rejected', () => {
  assert.equal(parseAddress(WALLET), WALLET);
  // 31 and 33 leading "1"s are valid base58 and 32-44 characters long, but decode to 31 and 33 bytes.
  for (const bad of [
    '1'.repeat(31),
    '1'.repeat(33),
    '0'.repeat(32),
    'O'.repeat(32),
    '',
    42,
    null,
    undefined,
    {},
  ]) {
    assert.throws(() => parseAddress(bad), TypeError);
  }
});

test('amounts: u64 base units as canonical strings or bigint; never numbers', () => {
  assert.equal(parseAmount('0'), 0n);
  assert.equal(parseAmount(U64_MAX.toString()), U64_MAX);
  assert.equal(parseAmount(5n), 5n);
  assert.throws(() => parseAmount((U64_MAX + 1n).toString()), RangeError);
  assert.throws(() => parseAmount(U64_MAX + 1n), RangeError);
  assert.throws(() => parseAmount('0', 'amount', { positive: true }), RangeError);
  assert.throws(() => parseAmount(-1n), RangeError);
  for (const bad of [
    '01',
    '1.5',
    '-1',
    '1e6',
    ' 1',
    '',
    '+1',
    '0x10',
    1000,
    1.5,
    Number.MAX_SAFE_INTEGER + 2,
    NaN,
    null,
  ]) {
    assert.throws(() => parseAmount(bad), TypeError, String(bad));
  }
});

test('formatUnits is exact arbitrary-precision arithmetic', () => {
  assert.equal(formatUnits(1234567n, 6), '1.234567');
  assert.equal(formatUnits(5n, 9), '0.000000005');
  assert.equal(formatUnits(1000n, 3), '1');
  assert.equal(formatUnits(-5n, 2), '-0.05');
  assert.equal(formatUnits(U64_MAX * U64_MAX, 0), (U64_MAX * U64_MAX).toString());
  assert.throws(() => formatUnits(1n, 1.5), RangeError);
});

test('base64 decoding is strict and canonical', () => {
  assert.deepEqual([...decodeBase64('AQID')], [1, 2, 3]);
  for (const bad of ['AQI', 'AQ*D', 'AQID====', 'A QID', 'QR==', 42]) {
    assert.throws(() => decodeBase64(bad), TypeError, String(bad));
  }
  assert.throws(() => decodeAccountData(['AQID', 'base58']), TypeError);
  assert.throws(() => decodeAccountData('AQID'), TypeError);
});

test('Clock sysvar: owner and exact size are checked', () => {
  assert.deepEqual(decodeClock({ owner: address(SYSVAR), data: clockBytes(9n, 99n) }), {
    slot: 9n,
    unixTimestamp: 99n,
  });
  assert.throws(() => decodeClock({ owner: address(WALLET), data: clockBytes(9n, 99n) }), /malformed/);
  assert.throws(() => decodeClock({ owner: address(SYSVAR), data: new Uint8Array(39) }), /malformed/);
  assert.throws(() => decodeClock({ owner: address(SYSVAR), data: new Uint8Array(48) }), /malformed/);
  assert.throws(() => decodeClock(null), /no Clock/);
});

test('configuration: RPC URLs and timeouts are validated without echoing secrets', async () => {
  assert.doesNotThrow(() => createRpc());
  assert.doesNotThrow(() => createRpc('http://127.0.0.1:8899'));
  for (const url of [
    'http://rpc.example.com/?api-key=SECRET',
    'https://user:SECRET@rpc.example.com',
    'ftp://rpc.example.com',
    'not a url SECRET',
  ]) {
    assert.throws(
      () => createRpc(url),
      (e: Error) => e instanceof TypeError && !e.message.includes('SECRET'),
    );
  }
  for (const timeoutMs of [0, -1, 1.5, NaN, Infinity, 600_001]) {
    assert.throws(() => deadlineSignal({ timeoutMs }), RangeError);
  }
  assert.equal(
    safeErrorMessage(new Error('failed https://rpc.example.com/?api-key=SECRET and wss://x.test/k')),
    'failed [url] and [url]',
  );
  assert.equal(
    await getClusterNetwork(
      fakeRpc({ getGenesisHash: () => 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' }),
    ),
    SOLANA_NETWORKS.devnet,
  );
});

test('error messages drop URLs, bearer tokens and key=value secrets; RPC errors become their status', async () => {
  const leaky = new Error(
    'denied: Authorization: Bearer abc.def-ghi api_key=SECRET1 token: "SECRET2" at https://x.test/?k=SECRET3',
  );
  const message = safeErrorMessage(leaky);
  assert.ok(!/SECRET|abc\.def/.test(message), message);
  assert.equal(safeErrorMessage('x'.repeat(400)).length, 301);
  const server = await rpcServer({}, () => ({ status: 401 }));
  try {
    const failure = await getSolBalance(createRpc(server.url), WALLET).catch((error: unknown) => error);
    assert.equal(safeErrorMessage(failure), 'RPC request failed with HTTP 401');
  } finally {
    await server.close();
  }
});

test('read-only RPC calls retry 429 with Retry-After; sendTransaction is never retried', async () => {
  const attempts: Record<string, number> = {};
  const server = await rpcServer(
    { getBalance: () => ({ context: { slot: 1 }, value: 5 }), sendTransaction: () => 'never reached' },
    (method) => {
      attempts[method] = (attempts[method] ?? 0) + 1;
      const stillLimited = method === 'sendTransaction' || (attempts[method] ?? 0) <= 2;
      return stillLimited ? { status: 429, headers: { 'retry-after': '0' } } : undefined;
    },
  );
  try {
    const rpc = createRpc(server.url);
    assert.equal((await getSolBalance(rpc, WALLET)).lamports, '5');
    assert.equal(attempts.getBalance, 3);
    // A broadcast is not idempotent from the caller's point of view: one attempt only.
    const wire = 'AQ==' as Parameters<typeof rpc.sendTransaction>[0];
    await assert.rejects(rpc.sendTransaction(wire, { encoding: 'base64' }).send(), /429/);
    assert.equal(attempts.sendTransaction, 1);
  } finally {
    await server.close();
  }
});

test('retries are bounded: three attempts, then the error', async () => {
  let attempts = 0;
  const server = await rpcServer({}, () => {
    attempts++;
    return { status: 503, headers: { 'retry-after': '0' } };
  });
  try {
    await assert.rejects(getSolBalance(createRpc(server.url), WALLET), /503/);
    assert.equal(attempts, 3);
  } finally {
    await server.close();
  }
});

test('callers can cancel operations', async () => {
  const controller = new AbortController();
  const calls: Call[] = [];
  const slow = fakeRpc(
    {
      getBalance: async (_p, signal) => {
        await delay(10_000, signal);
        return { context: { slot: 1n }, value: 1n };
      },
    },
    calls,
  );
  const pending = getSolBalance(slow, WALLET, { signal: controller.signal });
  controller.abort(new Error('user cancelled'));
  await assert.rejects(pending);
  await assert.rejects(getSolBalance(slow, WALLET, { timeoutMs: 20 }));
  const aborted = AbortSignal.abort();
  await assert.rejects(getSolBalance(slow, WALLET, { signal: aborted }));
});

test('SOL balance stays exact above 2^53 lamports', async () => {
  const rpc = fakeRpc({ getBalance: () => ({ context: { slot: 7n }, value: 9007199254740993n }) });
  assert.deepEqual(await getSolBalance(rpc, WALLET), {
    address: WALLET,
    lamports: '9007199254740993',
    sol: '9007199.254740993',
    slot: '7',
  });
  await assert.rejects(getSolBalance(rpc, '1'.repeat(31)), TypeError);
  await assert.rejects(
    getSolBalance(
      fakeRpc({
        getBalance: () => {
          throw new Error('node is behind');
        },
      }),
      WALLET,
    ),
  );
});

function tokenAccount(
  o: {
    owner?: string;
    mint?: string;
    amount?: unknown;
    decimals?: unknown;
    ui?: string;
    type?: string;
    program?: string;
    pubkey?: string;
  } = {},
) {
  const program = o.program ?? 'spl-token';
  return {
    pubkey: o.pubkey ?? '6yNun9THHtHWrvk9KAVVmtUDpWhQFsAUtStG7j2makHQ',
    account: {
      owner:
        program === 'spl-token-2022'
          ? TOKEN_PROGRAMS['spl-token-2022']
          : program === 'spl-token'
            ? TOKEN_PROGRAMS['spl-token']
            : program,
      data: {
        program,
        parsed: {
          type: o.type ?? 'account',
          info: {
            owner: o.owner ?? WALLET,
            mint: o.mint ?? MINT,
            tokenAmount: {
              amount: o.amount ?? '806002',
              decimals: o.decimals ?? 6,
              uiAmountString: o.ui ?? '0.806002',
            },
          },
        },
      },
    },
  };
}

const byProgram =
  (legacy: unknown[], t22: unknown[], slots = [10n, 9n]) =>
  (params: unknown[]) =>
    (params[1] as { programId: string }).programId === TOKEN_PROGRAMS['spl-token']
      ? { context: { slot: slots[0] }, value: legacy }
      : { context: { slot: slots[1] }, value: t22 };

test('token balances: both programs concurrently, exact amounts, per-program slots, stable order', async () => {
  const calls: Call[] = [];
  const rpc = fakeRpc(
    {
      getTokenAccountsByOwner: byProgram(
        [
          tokenAccount({ mint: MINT, pubkey: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE' }),
          tokenAccount({
            mint: '3sJgMz6NUf7zmsNfsgnJH6KKWxQaVkz8frAyKnEMAHy2',
            amount: U64_MAX.toString(),
            decimals: 0,
            ui: 'x',
          }),
        ],
        [tokenAccount({ program: 'spl-token-2022', amount: '1000', decimals: 2, ui: '20.5' })],
      ),
    },
    calls,
  );
  const result = await getTokenBalances(rpc, WALLET);
  assert.equal(calls.length, 2);
  assert.deepEqual(result.slots, { 'spl-token': '10', 'spl-token-2022': '9' });
  assert.deepEqual(
    result.accounts.map((a) => [a.program, a.mint.slice(0, 4), a.amount, a.units, a.rpcUiAmountString]),
    [
      ['spl-token', '3sJg', U64_MAX.toString(), U64_MAX.toString(), 'x'],
      ['spl-token', '4zMM', '806002', '0.806002', '0.806002'],
      // A scaled-UI Token-2022 mint: the RPC display amount differs from the raw units.
      ['spl-token-2022', '4zMM', '1000', '10', '20.5'],
    ],
  );
});

test('token balances reject malformed or mismatched RPC data', async () => {
  for (const [name, bad] of [
    ['fractional base units', tokenAccount({ amount: '1.5' })],
    ['u64 overflow', tokenAccount({ amount: (U64_MAX + 1n).toString() })],
    ['impossible decimals', tokenAccount({ decimals: 300 })],
    ['short mint', tokenAccount({ mint: '1'.repeat(31) })],
    ['wrong token authority', tokenAccount({ owner: MINT })],
    ['not a token account', tokenAccount({ type: 'mint' })],
    ['owned by another program', tokenAccount({ program: WALLET })],
    ['Token-2022 account in the legacy query', tokenAccount({ program: 'spl-token-2022' })],
  ] as const) {
    const rpc = fakeRpc({ getTokenAccountsByOwner: byProgram([bad], []) });
    await assert.rejects(getTokenBalances(rpc, WALLET), Error, name);
  }
});

test('token balances: one failing program fails the call and cancels the other request', async () => {
  let otherAborted = false;
  const rpc = fakeRpc({
    getTokenAccountsByOwner: async (params, signal) => {
      if ((params[1] as { programId: string }).programId === TOKEN_PROGRAMS['spl-token']) {
        throw new Error('rpc error');
      }
      try {
        await delay(5_000, signal);
      } catch {
        otherAborted = true;
      }
      return { context: { slot: 1n }, value: [] };
    },
  });
  await assert.rejects(getTokenBalances(rpc, WALLET), /rpc error/);
  await delay(10);
  assert.equal(otherAborted, true);
});

test('cluster identity: a Surfpool simulator reporting the mainnet genesis hash is identified', async () => {
  const mainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
  const devnet = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
  const cluster = (genesis: string, surfnet: boolean) =>
    fakeRpc({
      getGenesisHash: () => genesis,
      getVersion: () => ({
        'feature-set': 565236538,
        'solana-core': '4.2.2',
        ...(surfnet ? { 'surfnet-version': '1.6.0' } : {}),
      }),
    });
  // Answers recorded from https://402.surfnet.dev:8899 on 2026-11-30: mainnet genesis, surfnet-version 1.6.0.
  assert.deepEqual(await getClusterIdentity(cluster(mainnet, true)), {
    network: SOLANA_NETWORKS.mainnet,
    simulator: 'surfnet',
  });
  assert.deepEqual(await getClusterIdentity(cluster(mainnet, false)), {
    network: SOLANA_NETWORKS.mainnet,
    simulator: null,
  });
  assert.deepEqual(await getClusterIdentity(cluster(devnet, false)), {
    network: SOLANA_NETWORKS.devnet,
    simulator: null,
  });
});

test('limited reads: oversized responses are refused by declared length and while streaming', async () => {
  assert.equal(await readLimitedText(new Response('ok'), 2), 'ok');
  await assert.rejects(
    readLimitedText(new Response('{}', { headers: { 'content-length': '10000000' } }), 65_536),
    /larger than/,
  );
  await assert.rejects(
    readLimitedText(new Response(new Blob(['x'.repeat(70_000)]).stream()), 65_536),
    /larger than/,
  );
});
