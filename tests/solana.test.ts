// Offline: addresses, exact amounts, balances, prices. RPC and HTTP are faked; no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatUnits, parseAddress, parseBaseUnits } from '../src/solana/rpc.ts';
import { getSolBalance, getTokenBalances, TOKEN_PROGRAMS } from '../src/solana/balances.ts';
import {
  decodePriceUpdateV2, getOraclePrice, getTokenPrice, pythFeedAddress, PYTH_FEEDS, PYTH_RECEIVER_PROGRAM, StalePriceError, JUPITER_PRO_URL,
} from '../src/solana/prices.ts';
import { account, clockBytes, fakeRpc } from './helpers.ts';

const WALLET = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const MINT = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const SOL_FEED = PYTH_FEEDS['SOL/USD'] as string;

test('address parsing uses the decoded 32-byte length, not string length', () => {
  assert.equal(parseAddress(WALLET), WALLET);
  // 31 and 33 leading "1"s are valid base58 and 32-44 chars long, but decode to 31 and 33 bytes.
  for (const bad of ['1'.repeat(31), '1'.repeat(33), '0'.repeat(32), 'O'.repeat(32), '', 42, null]) {
    assert.throws(() => parseAddress(bad), TypeError);
  }
});

test('amounts are exact integer strings in base units', () => {
  assert.equal(parseBaseUnits('0'), 0n);
  assert.equal(parseBaseUnits('18446744073709551616'), 18446744073709551616n);
  for (const bad of ['01', '1.5', '-1', '1e6', ' 1', '', 1000, 1n]) assert.throws(() => parseBaseUnits(bad), TypeError);
  assert.equal(formatUnits(1234567n, 6), '1.234567');
  assert.equal(formatUnits(5n, 9), '0.000000005');
  assert.equal(formatUnits(1000n, 3), '1');
  assert.equal(formatUnits(-5n, 2), '-0.05');
  assert.equal(formatUnits(9007199254740993n, 0), '9007199254740993');
  assert.throws(() => formatUnits(1n, 1.5), RangeError);
});

test('SOL balance stays exact above 2^53 lamports', async () => {
  const rpc = fakeRpc({ getBalance: () => ({ context: { slot: 7n }, value: 9007199254740993n }) });
  assert.deepEqual(await getSolBalance(rpc, WALLET), { address: WALLET, lamports: '9007199254740993', sol: '9007199.254740993', slot: '7' });
  await assert.rejects(getSolBalance(rpc, '1'.repeat(31)), TypeError);
});

test('RPC failures propagate as errors', async () => {
  const rpc = fakeRpc({ getBalance: () => { throw new Error('node is behind'); } });
  await assert.rejects(getSolBalance(rpc, WALLET));
});

function tokenAccount(owner: string, mint: string, amount: unknown, decimals: unknown, ui: string, type = 'account') {
  return { pubkey: '6yNun9THHtHWrvk9KAVVmtUDpWhQFsAUtStG7j2makHQ', account: { data: { parsed: { type, info: { owner, mint, tokenAmount: { amount, decimals, uiAmountString: ui } } } } } };
}

test('token balances cover SPL Token and Token-2022 with exact amounts and decimals', async () => {
  const calls: { method: string; params: unknown[] }[] = [];
  const rpc = fakeRpc({
    getTokenAccountsByOwner: (params) => {
      const program = (params[1] as { programId: string }).programId;
      return program === TOKEN_PROGRAMS['spl-token']
        ? { context: { slot: 10n }, value: [tokenAccount(WALLET, MINT, '806002', 6, '0.806002')] }
        : { context: { slot: 9n }, value: [tokenAccount(WALLET, '3sJgMz6NUf7zmsNfsgnJH6KKWxQaVkz8frAyKnEMAHy2', '1000', 2, '20.5')] };
    },
  }, calls);
  const result = await getTokenBalances(rpc, WALLET);
  assert.equal(calls.length, 2);
  assert.equal(result.slot, '9');
  assert.deepEqual(result.accounts.map((a) => [a.program, a.amount, a.decimals, a.units, a.rpcUiAmountString]), [
    ['spl-token', '806002', 6, '0.806002', '0.806002'],
    // A scaled-UI Token-2022 mint: the RPC display amount differs from the raw units.
    ['spl-token-2022', '1000', 2, '10', '20.5'],
  ]);
});

test('token balances reject malformed RPC data instead of trusting it', async () => {
  for (const bad of [
    tokenAccount(WALLET, MINT, 806002, 6, '0.8'),         // amount as a number
    tokenAccount(WALLET, MINT, '1.5', 6, '0.8'),           // fractional base units
    tokenAccount(WALLET, MINT, '1', 300, '0.8'),           // impossible decimals
    tokenAccount(WALLET, '1'.repeat(31), '1', 6, '0.8'),   // mint that is not 32 bytes
    tokenAccount(MINT, MINT, '1', 6, '0.8'),               // owned by someone else
    tokenAccount(WALLET, MINT, '1', 6, '0.8', 'mint'),     // not a token account
  ]) {
    const rpc = fakeRpc({ getTokenAccountsByOwner: () => ({ context: { slot: 1n }, value: [bad] }) });
    await assert.rejects(getTokenBalances(rpc, WALLET));
  }
});

function jsonFetch(body: unknown, status = 200, seen: { url: string; headers: Headers }[] = []): typeof fetch {
  return async (input, init) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
}

test('Jupiter price: validated response, no invented timestamp or confidence', async () => {
  const seen: { url: string; headers: Headers }[] = [];
  const mint = 'So11111111111111111111111111111111111111112';
  const price = await getTokenPrice(mint, { apiKey: 'k', fetch: jsonFetch({ [mint]: { usdPrice: 71.5, blockId: 475556414, createdAt: '2024-06-05T08:55:25.527Z' } }, 200, seen) });
  assert.equal(price.usdPrice, 71.5);
  assert.equal(price.priceSlot, '475556414');
  assert.equal(price.publishTime, null); // createdAt is the token's creation date, not a price time
  assert.equal(price.confidence, null);
  assert.ok(seen[0]?.url.startsWith(JUPITER_PRO_URL));
  assert.equal(seen[0]?.headers.get('x-api-key'), 'k');
  for (const body of [{}, { [mint]: { usdPrice: '71.5' } }, { [mint]: { usdPrice: -1 } }, [], 'x']) {
    await assert.rejects(getTokenPrice(mint, { apiKey: 'k', fetch: jsonFetch(body) }));
  }
  await assert.rejects(getTokenPrice(mint, { apiKey: 'k', fetch: jsonFetch({}, 500) }), /HTTP 500/);
});

function priceUpdate(o: { feed?: string; level?: number; price?: bigint; conf?: bigint; expo?: number; publish?: bigint } = {}): Uint8Array {
  const level = o.level ?? 1;
  const d = new Uint8Array(8 + 32 + (level === 0 ? 2 : 1) + 32 + 8 + 8 + 4 + 8 + 8 + 8 + 8 + 8);
  d.set([34, 241, 35, 99, 157, 126, 244, 205]);
  const v = new DataView(d.buffer);
  let p = 40;
  d[p] = level; p += level === 0 ? 2 : 1;
  d.set(Buffer.from(o.feed ?? SOL_FEED, 'hex'), p); p += 32;
  v.setBigInt64(p, o.price ?? 7123000116n, true); p += 8;
  v.setBigUint64(p, o.conf ?? 2300592n, true); p += 8;
  v.setInt32(p, o.expo ?? -8, true); p += 4;
  v.setBigInt64(p, o.publish ?? 1_000_000n, true); p += 8 + 24;
  v.setBigUint64(p, 42n, true);
  return d;
}

function oracleRpc(data: Uint8Array, now: bigint, owner: string = PYTH_RECEIVER_PROGRAM, calls: { method: string; params: unknown[] }[] = []) {
  return fakeRpc({ getMultipleAccounts: () => ({ context: { slot: 5n }, value: [account(owner, data), account('Sysvar1111111111111111111111111111111111111', clockBytes(5n, now))] }) }, calls);
}

test('oracle price: exact decimals, confidence and publish time from one snapshot', async () => {
  const calls: { method: string; params: unknown[] }[] = [];
  const result = await getOraclePrice(oracleRpc(priceUpdate(), 1_000_010n, PYTH_RECEIVER_PROGRAM, calls), 'sol/usd');
  assert.equal(calls.length, 1);
  assert.equal((calls[0]?.params[0] as string[])[1], 'SysvarC1ock11111111111111111111111111111111');
  assert.equal(result.account, '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
  assert.deepEqual([result.asset, result.quoteCurrency, result.price, result.confidence, result.ageSeconds], ['SOL', 'USD', '71.23000116', '0.02300592', 10]);
  assert.equal(result.publishTime, new Date(1_000_000_000).toISOString());
});

test('oracle price freshness boundary and rejection of bad accounts', async () => {
  await getOraclePrice(oracleRpc(priceUpdate(), 1_000_060n), SOL_FEED);                                  // exactly 60s: allowed
  await assert.rejects(getOraclePrice(oracleRpc(priceUpdate(), 1_000_061n), SOL_FEED), StalePriceError);  // 61s: stale
  await assert.rejects(getOraclePrice(oracleRpc(priceUpdate(), 1_000_000n, MINT), SOL_FEED), /not owned/);
  await assert.rejects(getOraclePrice(oracleRpc(priceUpdate({ feed: PYTH_FEEDS['BTC/USD'] }), 1_000_000n), SOL_FEED), /different feed/);
  await assert.rejects(getOraclePrice(oracleRpc(priceUpdate({ level: 0 }), 1_000_000n), SOL_FEED), /partially verified/);
  await assert.rejects(getOraclePrice(oracleRpc(new Uint8Array(134), 1_000_000n), SOL_FEED), /PriceUpdateV2/);
  await assert.rejects(getOraclePrice(oracleRpc(priceUpdate(), 0n), 'not-a-feed'), TypeError);
});

test('Pyth push-feed address and decoder match the live SOL/USD account layout', async () => {
  assert.equal(await pythFeedAddress(SOL_FEED), '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE');
  const u = decodePriceUpdateV2(priceUpdate({ expo: 2, price: 3n }));
  assert.deepEqual([u.price, u.exponent, u.verificationLevel, u.postedSlot], [3n, 2, 'full', 42n]);
});
