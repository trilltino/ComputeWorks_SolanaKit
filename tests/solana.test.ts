// Offline: validation, balances, prices and RPC retries. RPC and HTTP are faked or served on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { address } from '@solana/kit';
import { getSolBalance, getTokenBalances, TOKEN_PROGRAMS } from '../solana/balances.ts';
import { getTokenPrice, JUPITER_PRICE_URL } from '../solana/jupiter.ts';
import {
  decodePriceUpdateV2,
  getOraclePrice,
  pythFeedAddress,
  PYTH_FEEDS,
  PYTH_RECEIVER_PROGRAM,
  StalePriceError,
} from '../solana/pyth.ts';
import {
  decodeAccountData,
  createRpc,
  decodeBase64,
  deadlineSignal,
  formatUnits,
  getClusterNetwork,
  parseAddress,
  parseAmount,
  decodeClock,
  safeErrorMessage,
  SOLANA_NETWORKS,
  U64_MAX,
} from '../solana/rpc.ts';
import { account, clockBytes, delay, fakeRpc, rpcServer, SYSVAR, type Call } from './helpers.ts';

const WALLET = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SOL_FEED = PYTH_FEEDS['SOL/USD'];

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

function jsonFetch(
  body: unknown,
  status = 200,
  seen: { url: string; headers: Headers }[] = [],
  headers: Record<string, string> = {},
): typeof fetch {
  return async (input, init) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  };
}

test('Jupiter: official endpoint, validated response, no invented timestamp or confidence', async () => {
  const seen: { url: string; headers: Headers }[] = [];
  const mint = 'So11111111111111111111111111111111111111112';
  const item = { usdPrice: 71.5, blockId: 475556414, createdAt: '2024-06-05T08:55:25.527Z', decimals: 9 };
  const price = await getTokenPrice(mint, { apiKey: 'k', fetch: jsonFetch({ [mint]: item }, 200, seen) });
  assert.deepEqual(
    [price.usdPrice, price.priceSlot, price.publishTime, price.confidence, price.market],
    [71.5, '475556414', null, null, 'solana-mainnet'],
  );
  assert.ok(seen[0]?.url.startsWith(JUPITER_PRICE_URL));
  assert.equal(seen[0]?.headers.get('x-api-key'), 'k');
  await getTokenPrice(mint, { fetch: jsonFetch({ [mint]: item }, 200, seen) });
  assert.equal(seen[1]?.headers.get('x-api-key'), null);
  assert.equal(
    (await getTokenPrice(mint, { fetch: jsonFetch({ [mint]: { ...item, blockId: null } }) })).priceSlot,
    null,
  );
  for (const body of [
    {},
    { [mint]: { usdPrice: '71.5' } },
    { [mint]: { usdPrice: -1 } },
    { [mint]: { ...item, blockId: 1.5 } },
    [],
    'x',
    'not json',
  ]) {
    await assert.rejects(getTokenPrice(mint, { fetch: jsonFetch(body) }), Error, JSON.stringify(body));
  }
  await assert.rejects(getTokenPrice(mint, { fetch: jsonFetch({}, 500) }), /HTTP 500/);
});

test('Jupiter: oversized responses are refused before parsing', async () => {
  const mint = 'So11111111111111111111111111111111111111112';
  await assert.rejects(
    getTokenPrice(mint, { fetch: jsonFetch('{}', 200, [], { 'content-length': '10000000' }) }),
    /larger than/,
  );
  const big = `{"pad":"${'x'.repeat(70_000)}"}`;
  await assert.rejects(
    getTokenPrice(mint, { fetch: async () => new Response(new Blob([big]).stream()) }),
    /larger than/,
  );
});

function priceUpdate(
  o: {
    feed?: string;
    level?: number;
    price?: bigint;
    conf?: bigint;
    expo?: number;
    publish?: bigint;
    posted?: bigint;
    size?: number;
  } = {},
): Uint8Array {
  const level = o.level ?? 1;
  const d = new Uint8Array(o.size ?? 134);
  d.set([34, 241, 35, 99, 157, 126, 244, 205]);
  const v = new DataView(d.buffer);
  let p = 40;
  d[p] = level;
  p += level === 0 ? 2 : 1;
  d.set(Buffer.from(o.feed ?? SOL_FEED, 'hex'), p);
  p += 32;
  v.setBigInt64(p, o.price ?? 7123000116n, true);
  p += 8;
  v.setBigUint64(p, o.conf ?? 2300592n, true);
  p += 8;
  v.setInt32(p, o.expo ?? -8, true);
  p += 4;
  v.setBigInt64(p, o.publish ?? 1_000_000n, true);
  p += 8 + 24;
  if (p + 8 <= d.length) v.setBigUint64(p, o.posted ?? 42n, true);
  return d;
}

function oracleRpc(
  data: Uint8Array,
  now: bigint,
  o: { owner?: string; clockOwner?: string; clockSlot?: bigint; contextSlot?: bigint } = {},
  calls: Call[] = [],
) {
  return fakeRpc(
    {
      getMultipleAccounts: () => ({
        context: { slot: o.contextSlot ?? 50n },
        value: [
          account(o.owner ?? PYTH_RECEIVER_PROGRAM, data),
          account(o.clockOwner ?? SYSVAR, clockBytes(o.clockSlot ?? 50n, now)),
        ],
      }),
    },
    calls,
  );
}

test('oracle price: exact decimals, confidence and publish time from one snapshot', async () => {
  const calls: Call[] = [];
  const result = await getOraclePrice(oracleRpc(priceUpdate(), 1_000_010n, {}, calls), 'sol/usd');
  assert.equal(calls.length, 1);
  assert.equal((calls[0]?.params[0] as string[])[1], 'SysvarC1ock11111111111111111111111111111111');
  assert.equal(result.account, '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
  assert.deepEqual(
    [
      result.asset,
      result.quoteCurrency,
      result.price,
      result.confidence,
      result.ageSeconds,
      result.postedSlot,
    ],
    ['SOL', 'USD', '71.23000116', '0.02300592', 10, '42'],
  );
  assert.equal(result.publishTime, new Date(1_000_000_000).toISOString());
});

test('oracle price: freshness, future timestamps and configuration bounds', async () => {
  await getOraclePrice(oracleRpc(priceUpdate(), 1_000_060n), SOL_FEED); // exactly 60 s: allowed
  await assert.rejects(getOraclePrice(oracleRpc(priceUpdate(), 1_000_061n), SOL_FEED), StalePriceError);
  assert.equal((await getOraclePrice(oracleRpc(priceUpdate(), 999_940n), SOL_FEED)).ageSeconds, -60); // clock 60 s behind: tolerated
  await assert.rejects(
    getOraclePrice(oracleRpc(priceUpdate(), 999_939n), SOL_FEED),
    /ahead of the cluster clock/,
  );
  await assert.rejects(
    getOraclePrice(oracleRpc(priceUpdate(), 1_000_005n), SOL_FEED, { maxAgeSeconds: 0 }),
    StalePriceError,
  );
  for (const maxAgeSeconds of [-1, 1.5, NaN, Infinity, 31_536_001]) {
    await assert.rejects(
      getOraclePrice(oracleRpc(priceUpdate(), 1_000_000n), SOL_FEED, { maxAgeSeconds }),
      RangeError,
    );
  }
  await assert.rejects(
    getOraclePrice(oracleRpc(priceUpdate(), 1_000_000n), SOL_FEED, { maxFutureSeconds: -5 }),
    RangeError,
  );
  await assert.rejects(
    getOraclePrice(oracleRpc(priceUpdate(), 1_000_000n), SOL_FEED, { shard: 70_000 }),
    RangeError,
  );
});

test('oracle price: exponent, price, timestamp and account checks', async () => {
  const now = 1_000_000n;
  const rejects = (data: Uint8Array, pattern: RegExp, o = {}, opts = {}) =>
    assert.rejects(getOraclePrice(oracleRpc(data, now, o), SOL_FEED, opts), pattern);
  await rejects(priceUpdate({ expo: 33 }), /exponent 33/);
  await rejects(priceUpdate({ expo: -33 }), /exponent -33/);
  await rejects(priceUpdate({ expo: 2_147_483_647 }), /exponent/);
  assert.equal(
    (await getOraclePrice(oracleRpc(priceUpdate({ expo: 2, price: 3n }), now), SOL_FEED)).price,
    '300',
  );
  assert.equal(
    (await getOraclePrice(oracleRpc(priceUpdate({ expo: -32, price: 1n }), now), SOL_FEED)).price,
    `0.${'0'.repeat(31)}1`,
  );
  await rejects(priceUpdate({ price: 0n }), /not positive/);
  await rejects(priceUpdate({ price: -5n }), /not positive/);
  assert.equal(
    (
      await getOraclePrice(oracleRpc(priceUpdate({ price: -5n }), now), SOL_FEED, {
        requirePositivePrice: false,
      })
    ).price,
    '-0.00000005',
  );
  await rejects(
    priceUpdate({ publish: 0n }),
    /publish time is invalid/,
    {},
    { maxFutureSeconds: 31_536_000, maxAgeSeconds: 31_536_000 },
  );
  await rejects(priceUpdate({ publish: 2n ** 62n }), /publish time is invalid/);
  await rejects(priceUpdate(), /not owned/, { owner: MINT });
  await rejects(priceUpdate({ feed: PYTH_FEEDS['BTC/USD'] }), /different feed/);
  await rejects(priceUpdate({ level: 0 }), /partially verified/);
  await rejects(priceUpdate({ size: 133 }), /PriceUpdateV2/);
  await rejects(new Uint8Array(134), /PriceUpdateV2/);
  await rejects(priceUpdate(), /Clock sysvar account is malformed/, { clockOwner: MINT });
  await rejects(priceUpdate(), /ahead of the RPC context slot/, { clockSlot: 51n });
  await rejects(priceUpdate({ posted: 51n }), /posted after/);
  await assert.rejects(getOraclePrice(oracleRpc(priceUpdate(), now), 'not-a-feed'), TypeError);
});

test('Pyth push-feed address and decoder match the live SOL/USD account layout', async () => {
  assert.equal(await pythFeedAddress(SOL_FEED), '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
  const u = decodePriceUpdateV2(priceUpdate({ expo: 2, price: 3n }));
  assert.deepEqual([u.price, u.exponent, u.verificationLevel, u.postedSlot], [3n, 2, 'full', 42n]);
});
