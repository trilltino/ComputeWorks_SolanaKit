// Pyth oracle prices read from the sponsored push-feed accounts on Solana, with the
// Clock sysvar from the same RPC snapshot. (Pyth's Hermes HTTP API needs an API key.)
// Prices are exact integers with a decimal exponent; nothing is converted to floats.
import { address, getProgramDerivedAddress } from '@solana/kit';
import {
  decodeAccountData,
  deadlineSignal,
  formatUnits,
  toHex,
  decodeClock,
  CLOCK_SYSVAR,
  type ClockSnapshot,
  type ReadOptions,
  type SolanaRpc,
} from './rpc.ts';

/** Pyth Solana Receiver (owns price update accounts) and push oracle (derives sponsored feed addresses). */
export const PYTH_RECEIVER_PROGRAM = address('rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ');
const PYTH_PUSH_ORACLE_PROGRAM = address('pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT');

/** A few feed ids (checked against Hermes /v2/price_feeds). Any 32-byte feed id is accepted. */
export const PYTH_FEEDS = Object.freeze({
  'SOL/USD': 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d',
  'BTC/USD': 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
  'ETH/USD': 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace',
  'USDC/USD': 'eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a',
});
type KnownFeed = keyof typeof PYTH_FEEDS;
const isKnownFeed = (name: string): name is KnownFeed => Object.hasOwn(PYTH_FEEDS, name);

/** Anchor discriminator sha256("account:PriceUpdateV2")[0..8]. The account is always allocated at 134 bytes. */
const PRICE_UPDATE_V2 = Uint8Array.from([34, 241, 35, 99, 157, 126, 244, 205]);
const PRICE_UPDATE_V2_SIZE = 134;
/**
 * This kit's supported exponent range, not a protocol limit: Pyth publishes no bound,
 * and live feeds use small negative exponents (SOL/USD: -8). Exponents outside it are
 * refused before any scaling, so an untrusted account cannot force a huge `10n ** exponent`
 * or an enormous decimal string.
 */
const MIN_SUPPORTED_EXPONENT = -32;
const MAX_SUPPORTED_EXPONENT = 32;
const MAX_UNIX_SECONDS = 253_402_300_799n; // 9999-12-31, the last date toISOString() can print in four digits

export interface PythPriceUpdate {
  feedId: string;
  verificationLevel: 'full' | 'partial';
  price: bigint;
  confidence: bigint;
  exponent: number;
  publishTime: bigint;
  postedSlot: bigint;
}

/** PriceUpdateV2: discriminator, write_authority, verification_level (Borsh enum), price message, posted_slot. */
export function decodePriceUpdateV2(data: Uint8Array): PythPriceUpdate {
  if (data.length !== PRICE_UPDATE_V2_SIZE || !PRICE_UPDATE_V2.every((byte, i) => data[i] === byte)) {
    throw new Error('Not a Pyth PriceUpdateV2 account');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const level = data[40];
  if (level !== 0 && level !== 1) throw new Error('Unknown Pyth verification level');
  // The price message follows the enum: 1 byte for Full, 2 for Partial (which carries num_signatures).
  const start = level === 1 ? 41 : 42;
  return {
    feedId: toHex(data.subarray(start, start + 32)),
    verificationLevel: level === 1 ? 'full' : 'partial',
    price: view.getBigInt64(start + 32, true),
    confidence: view.getBigUint64(start + 40, true),
    exponent: view.getInt32(start + 48, true),
    publishTime: view.getBigInt64(start + 52, true),
    // start + 60 prev_publish_time, start + 68 ema_price, start + 76 ema_conf
    postedSlot: view.getBigUint64(start + 84, true),
  };
}

export function parseFeedId(input: unknown): string {
  if (typeof input !== 'string') throw new TypeError('feed id must be a string');
  const name = input.toUpperCase();
  const id = (isKnownFeed(name) ? PYTH_FEEDS[name] : input).replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(id)) {
    throw new TypeError(`feed id must be 32-byte hex or one of ${Object.keys(PYTH_FEEDS).join(', ')}`);
  }
  return id;
}

/** Sponsored push-feed account: PDA of the push oracle with seeds [u16le shard, feed id]. */
export async function pythFeedAddress(feedId: string, shard = 0) {
  if (!Number.isInteger(shard) || shard < 0 || shard > 0xffff) {
    throw new RangeError('shard must be an integer from 0 to 65535');
  }
  const shardBytes = new Uint8Array(2);
  new DataView(shardBytes.buffer).setUint16(0, shard, true);
  const [pda] = await getProgramDerivedAddress({
    programAddress: PYTH_PUSH_ORACLE_PROGRAM,
    seeds: [shardBytes, Buffer.from(parseFeedId(feedId), 'hex')],
  });
  return pda;
}

export interface OraclePrice {
  source: 'pyth-push-feed';
  account: string;
  feedId: string;
  asset: string | null;
  quoteCurrency: string | null;
  /** Exact decimal strings. */
  price: string;
  confidence: string;
  priceRaw: string;
  confidenceRaw: string;
  exponent: number;
  publishTime: string;
  /** Cluster clock minus publish time. Negative (within maxFutureSeconds) when the cluster clock lags the publisher. */
  ageSeconds: number;
  postedSlot: string;
  clusterSlot: string;
}

export class StalePriceError extends Error {
  override name = 'StalePriceError';
}

export interface OracleOptions extends ReadOptions {
  /** Default 60. */
  maxAgeSeconds?: number;
  /** How far the publish time may be ahead of the cluster clock. Default 60. */
  maxFutureSeconds?: number;
  shard?: number;
  /** Default true: right for asset prices. Set false for feeds where zero or negative values are legitimate. */
  requirePositivePrice?: boolean;
}

function seconds(value: number | undefined, fallback: number, label: string): bigint {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0 || resolved > 31_536_000) {
    throw new RangeError(`${label} must be an integer number of seconds from 0 to 31536000`);
  }
  return BigInt(resolved);
}

/**
 * Latest Pyth price from the sponsored push-feed account. The price account and the
 * Clock sysvar come from one getMultipleAccounts call, so the age is measured against
 * the same snapshot. Refuses stale, future-dated, partially verified or malformed updates.
 */
export async function getOraclePrice(
  rpc: SolanaRpc,
  feed: unknown,
  options: OracleOptions = {},
): Promise<OraclePrice> {
  const feedId = parseFeedId(feed);
  const maxAge = seconds(options.maxAgeSeconds, 60, 'maxAgeSeconds');
  const maxFuture = seconds(options.maxFutureSeconds, 60, 'maxFutureSeconds');
  const account = await pythFeedAddress(feedId, options.shard ?? 0);
  const { context, value } = await rpc
    .getMultipleAccounts([account, CLOCK_SYSVAR], {
      encoding: 'base64',
      commitment: options.commitment ?? 'confirmed',
    })
    .send({ abortSignal: deadlineSignal(options) });
  const [priceAccount, clockAccount] = value;
  const clock = decodeClock(
    clockAccount
      ? { owner: clockAccount.owner, data: decodeAccountData(clockAccount.data, 'Clock data') }
      : null,
  );
  if (!priceAccount) throw new Error(`No Pyth push-feed account ${account} for this feed on this cluster`);
  if (priceAccount.owner !== PYTH_RECEIVER_PROGRAM) {
    throw new Error('Price account is not owned by the Pyth receiver program');
  }
  const update = decodePriceUpdateV2(decodeAccountData(priceAccount.data, 'price account data'));
  checkUpdate(update, feedId, clock, context.slot, options.requirePositivePrice ?? true);

  const age = clock.unixTimestamp - update.publishTime;
  if (age > maxAge) throw new StalePriceError(`Price is ${age}s old (limit ${maxAge}s)`);
  if (-age > maxFuture) {
    throw new Error(`Price publish time is ${-age}s ahead of the cluster clock (limit ${maxFuture}s)`);
  }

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
    ageSeconds: Number(age),
    postedSlot: update.postedSlot.toString(),
    clusterSlot: context.slot.toString(),
  };
}

function checkUpdate(
  update: PythPriceUpdate,
  feedId: string,
  clock: ClockSnapshot,
  contextSlot: bigint,
  requirePositive: boolean,
): void {
  if (update.feedId !== feedId) throw new Error('Price account holds a different feed');
  if (update.verificationLevel !== 'full') throw new Error('Price update is only partially verified');
  if (update.exponent < MIN_SUPPORTED_EXPONENT || update.exponent > MAX_SUPPORTED_EXPONENT) {
    throw new Error(
      `Price exponent ${update.exponent} is outside this kit's supported range ${MIN_SUPPORTED_EXPONENT}..${MAX_SUPPORTED_EXPONENT}`,
    );
  }
  if (requirePositive && update.price <= 0n) throw new Error('Price is not positive');
  if (update.publishTime <= 0n || update.publishTime > MAX_UNIX_SECONDS) {
    throw new Error('Price publish time is invalid');
  }
  if (clock.unixTimestamp <= 0n || clock.unixTimestamp > MAX_UNIX_SECONDS) {
    throw new Error('Cluster clock is invalid');
  }
  if (clock.slot > contextSlot) throw new Error('Clock sysvar is ahead of the RPC context slot');
  if (update.postedSlot > clock.slot) {
    throw new Error('Price update was posted after the observed clock slot');
  }
}
