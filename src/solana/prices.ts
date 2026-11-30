// Read-only market and oracle prices. Adapted from CoralOS
// packages/solana-agent-tools/src/prices.ts (MIT, Solana Foundation). Changes:
// - Oracle prices are read from Pyth's on-chain push-feed accounts through Solana RPC.
//   Since the Pyth Core upgrade (26 Aug 2026) Hermes, which the original used, rejects
//   requests without an API key (verified: HTTP 401 on /v2/updates/price/latest).
// - Prices stay exact integers with their exponent; no float scaling.
// - Freshness is checked against the cluster Clock from the same RPC snapshot.
// - Jupiter's `createdAt` is the token's creation time, not a price time, so it is not
//   reported as a timestamp. Jupiter returns no publish time or confidence.
import { address, getProgramDerivedAddress, type Commitment } from '@solana/kit';
import {
  base64Bytes, decodeClock, formatUnits, hex, isRecord, parseAddress, CLOCK_SYSVAR, DEFAULT_TIMEOUT_MS,
  type SolanaRpc,
} from './rpc.ts';

// ---------------------------------------------------------------- Jupiter

export const JUPITER_LITE_URL = 'https://lite-api.jup.ag/price/v3';
export const JUPITER_PRO_URL = 'https://api.jup.ag/price/v3';

export interface TokenPrice {
  source: 'jupiter-price-api-v3';
  market: 'solana-mainnet';
  mint: string;
  quoteCurrency: 'USD';
  /** As returned by Jupiter (a JSON number). Do not use it for settlement arithmetic. */
  usdPrice: number;
  /** Jupiter's `blockId`: the mainnet slot of the price data. */
  priceSlot: string | null;
  publishTime: null;
  confidence: null;
}

export interface JupiterOptions { apiKey?: string; fetch?: typeof fetch; timeoutMs?: number }

/** USD price of a mainnet mint from Jupiter Price API V3. Uses the keyed Pro URL when an API key is set. */
export async function getTokenPrice(mintInput: unknown, opts: JupiterOptions = {}): Promise<TokenPrice> {
  const mint = parseAddress(mintInput, 'mint');
  const apiKey = opts.apiKey ?? process.env.JUPITER_API_KEY;
  const url = new URL(apiKey ? JUPITER_PRO_URL : JUPITER_LITE_URL);
  url.searchParams.set('ids', mint);
  const res = await (opts.fetch ?? fetch)(url, {
    headers: apiKey ? { 'x-api-key': apiKey } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Jupiter price API returned HTTP ${res.status}`);
  const body: unknown = await res.json();
  if (!isRecord(body)) throw new Error('Jupiter price response is not an object');
  const item = body[mint];
  if (item === undefined || item === null) throw new Error(`Jupiter returned no price for ${mint}`);
  if (!isRecord(item) || typeof item.usdPrice !== 'number' || !Number.isFinite(item.usdPrice) || item.usdPrice <= 0) {
    throw new Error(`Jupiter price for ${mint} is malformed`);
  }
  const block = item.blockId;
  return {
    source: 'jupiter-price-api-v3',
    market: 'solana-mainnet',
    mint,
    quoteCurrency: 'USD',
    usdPrice: item.usdPrice,
    priceSlot: typeof block === 'number' && Number.isSafeInteger(block) && block >= 0 ? String(block) : null,
    publishTime: null,
    confidence: null,
  };
}

// ---------------------------------------------------------------- Pyth push feeds

/** Pyth Solana Receiver (owns price update accounts) and push-oracle (derives sponsored feed addresses). */
export const PYTH_RECEIVER_PROGRAM = address('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
export const PYTH_PUSH_ORACLE_PROGRAM = address('pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT');
/** Anchor discriminator: sha256("account:PriceUpdateV2")[0..8]. */
const PRICE_UPDATE_V2 = Uint8Array.from([34, 241, 35, 99, 157, 126, 244, 205]);

/** A few feed ids (checked against Hermes /v2/price_feeds). Any 32-byte feed id is accepted. */
export const PYTH_FEEDS: Record<string, string> = {
  'SOL/USD': 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d',
  'BTC/USD': 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
  'ETH/USD': 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace',
  'USDC/USD': 'eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a',
};

export interface PythPriceUpdate {
  feedId: string;
  verificationLevel: 'full' | 'partial';
  price: bigint;
  confidence: bigint;
  exponent: number;
  publishTime: bigint;
  postedSlot: bigint;
}

/** Decode a PriceUpdateV2 account: disc, write_authority, verification_level (Borsh enum), price message, posted_slot. */
export function decodePriceUpdateV2(data: Uint8Array): PythPriceUpdate {
  if (data.length < 8 || !PRICE_UPDATE_V2.every((b, i) => data[i] === b)) throw new Error('Not a Pyth PriceUpdateV2 account');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 40;
  const level = data[o];
  if (level !== 0 && level !== 1) throw new Error('Unknown Pyth verification level');
  o += level === 0 ? 2 : 1;
  if (data.length < o + 32 + 8 + 8 + 4 + 8 + 8 + 8 + 8 + 8) throw new Error('PriceUpdateV2 account is too short');
  const feedId = hex(data.subarray(o, o + 32)); o += 32;
  const price = view.getBigInt64(o, true); o += 8;
  const confidence = view.getBigUint64(o, true); o += 8;
  const exponent = view.getInt32(o, true); o += 4;
  const publishTime = view.getBigInt64(o, true); o += 8;
  o += 8 + 8 + 8; // prev_publish_time, ema_price, ema_conf
  const postedSlot = view.getBigUint64(o, true);
  return { feedId, verificationLevel: level === 1 ? 'full' : 'partial', price, confidence, exponent, publishTime, postedSlot };
}

export function parseFeedId(input: unknown): string {
  if (typeof input !== 'string') throw new TypeError('feed id must be a string');
  const id = (PYTH_FEEDS[input.toUpperCase()] ?? input).replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) throw new TypeError('feed id must be 32-byte hex or one of ' + Object.keys(PYTH_FEEDS).join(', '));
  return id;
}

export async function pythFeedAddress(feedId: string, shard = 0) {
  const shardBytes = new Uint8Array(2);
  new DataView(shardBytes.buffer).setUint16(0, shard, true);
  const [pda] = await getProgramDerivedAddress({ programAddress: PYTH_PUSH_ORACLE_PROGRAM, seeds: [shardBytes, Buffer.from(feedId, 'hex')] });
  return pda;
}

export interface OraclePrice {
  source: 'pyth-push-feed';
  account: string;
  feedId: string;
  asset: string | null;
  quoteCurrency: string | null;
  price: string;
  confidence: string;
  priceRaw: string;
  confidenceRaw: string;
  exponent: number;
  publishTime: string;
  ageSeconds: number;
  clusterSlot: string;
}

export class StalePriceError extends Error {}

export interface OracleOptions { maxAgeSeconds?: number; shard?: number; commitment?: Commitment; timeoutMs?: number }

/**
 * Latest Pyth price from the sponsored push-feed account on the RPC's cluster.
 * Reads the price account and the Clock sysvar in one getMultipleAccounts call, so
 * the age is measured against the same snapshot. Rejects stale or partially verified updates.
 */
export async function getOraclePrice(rpc: SolanaRpc, feed: unknown, opts: OracleOptions = {}): Promise<OraclePrice> {
  const feedId = parseFeedId(feed);
  const maxAge = opts.maxAgeSeconds ?? 60;
  const account = await pythFeedAddress(feedId, opts.shard ?? 0);
  const { context, value } = await rpc.getMultipleAccounts([account, CLOCK_SYSVAR], { encoding: 'base64', commitment: opts.commitment ?? 'confirmed' })
    .send({ abortSignal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
  const [priceAccount, clockAccount] = value;
  if (!clockAccount) throw new Error('RPC returned no Clock sysvar');
  if (!priceAccount) throw new Error(`No Pyth push-feed account ${account} for this feed on this cluster`);
  if (priceAccount.owner !== PYTH_RECEIVER_PROGRAM) throw new Error('Price account is not owned by the Pyth receiver program');
  const update = decodePriceUpdateV2(base64Bytes(priceAccount.data));
  if (update.feedId !== feedId) throw new Error('Price account holds a different feed');
  if (update.verificationLevel !== 'full') throw new Error('Price update is only partially verified');
  const clock = decodeClock(base64Bytes(clockAccount.data));
  const age = Number(clock.unixTimestamp - update.publishTime);
  if (age > maxAge) throw new StalePriceError(`Price is ${age}s old (limit ${maxAge}s)`);
  const symbol = Object.entries(PYTH_FEEDS).find(([, id]) => id === feedId)?.[0] ?? null;
  const decimals = update.exponent <= 0 ? -update.exponent : 0;
  const scale = update.exponent > 0 ? 10n ** BigInt(update.exponent) : 1n;
  return {
    source: 'pyth-push-feed',
    account,
    feedId,
    asset: symbol?.split('/')[0] ?? null,
    quoteCurrency: symbol?.split('/')[1] ?? null,
    price: formatUnits(update.price * scale, decimals),
    confidence: formatUnits(update.confidence * scale, decimals),
    priceRaw: update.price.toString(),
    confidenceRaw: update.confidence.toString(),
    exponent: update.exponent,
    publishTime: new Date(Number(update.publishTime) * 1000).toISOString(),
    ageSeconds: age,
    clusterSlot: context.slot.toString(),
  };
}
