// Shared RPC configuration and input validation. Every primitive takes an `rpc`
// argument, so callers choose the cluster and tests inject a transport.
import { address, createSolanaRpc, type Address, type Commitment } from '@solana/kit';

export const DEVNET_RPC_URL = 'https://api.devnet.solana.com';

/** CAIP-2 identifiers: "solana:" + the first 32 characters of the genesis hash. */
export const SOLANA_NETWORKS = {
  devnet: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  testnet: 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z',
  mainnet: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
} as const;

export const CLOCK_SYSVAR = address('SysvarC1ock11111111111111111111111111111111');
const SYSVAR_PROGRAM = address('Sysvar1111111111111111111111111111111111111');
export const U64_MAX = 2n ** 64n - 1n;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 600_000;

export type SolanaRpc = ReturnType<typeof createSolanaRpc>;

export interface CallOptions {
  /** Per-call deadline. Default 15 s. */
  timeoutMs?: number;
  /** Cancels the call from the caller's side. */
  signal?: AbortSignal;
}
export interface ReadOptions extends CallOptions {
  commitment?: Commitment;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** https, or http to this machine. Errors never echo the URL, which may embed an API token. */
export function checkHttpUrl(input: string | URL, label: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError(`${label} is not a valid URL`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
    throw new TypeError(`${label} must use https (or http on localhost)`);
  }
  if (url.username || url.password) throw new TypeError(`${label} must not contain credentials`);
  return url;
}

/** Devnet unless a URL is given. Never falls back to mainnet. */
export function createRpc(url?: string): SolanaRpc {
  if (!url) return createSolanaRpc(DEVNET_RPC_URL);
  checkHttpUrl(url, 'RPC URL');
  return createSolanaRpc(url);
}

/** One AbortSignal for a call: the caller's signal, if any, plus a validated timeout. */
export function deadline(opts: CallOptions = {}): AbortSignal {
  const ms = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  const timeout = AbortSignal.timeout(ms);
  return opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
}

/** The CAIP-2 network of the cluster behind `rpc`, from its genesis hash. One RPC call. */
export async function getClusterNetwork(rpc: SolanaRpc, opts: CallOptions = {}): Promise<string> {
  const genesis = await rpc.getGenesisHash().send({ abortSignal: deadline(opts) });
  return `solana:${genesis.slice(0, 32)}`;
}

/** Kit's parser: base58 that decodes to exactly 32 bytes. */
export function parseAddress(value: unknown, label = 'address'): Address {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a base58 string`);
  try {
    return address(value);
  } catch {
    throw new TypeError(`${label} is not a valid Solana address`);
  }
}

const U64_DIGITS = /^(0|[1-9][0-9]{0,19})$/;

/**
 * A lamport or SPL token amount: a u64 given as a canonical decimal string (the JSON
 * form) or a bigint. Numbers are refused because they cannot represent every u64.
 */
export function parseAmount(value: unknown, label = 'amount', { positive = false } = {}): bigint {
  let amount: bigint;
  if (typeof value === 'bigint') amount = value;
  else if (typeof value === 'string' && U64_DIGITS.test(value)) amount = BigInt(value);
  else throw new TypeError(`${label} must be an integer string in base units`);
  if (amount < (positive ? 1n : 0n) || amount > U64_MAX) {
    throw new RangeError(`${label} must be ${positive ? 'from 1' : 'from 0'} to ${U64_MAX} base units`);
  }
  return amount;
}

/** Exact decimal string for `amount * 10^-decimals`. Arbitrary precision; no floating point. */
export function formatUnits(amount: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new RangeError('decimals must be 0..255');
  }
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Canonical base64 only: Buffer.from() alone silently skips invalid characters. */
export function decodeBase64(value: unknown, label = 'base64 data'): Uint8Array {
  if (typeof value !== 'string' || value.length % 4 !== 0 || !BASE64.test(value)) {
    throw new TypeError(`${label} is not valid base64`);
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new TypeError(`${label} is not canonical base64`);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Account data as Kit returns it for `encoding: 'base64'`. */
export function accountData(data: unknown, label = 'account data'): Uint8Array {
  if (!Array.isArray(data) || data.length !== 2 || data[1] !== 'base64') {
    throw new TypeError(`${label} is not base64-encoded`);
  }
  return decodeBase64(data[0], label);
}

export interface AccountSnapshot {
  owner: Address;
  data: Uint8Array;
}
export interface ClockSnapshot {
  slot: bigint;
  unixTimestamp: bigint;
}

/** Clock sysvar: 40 bytes owned by the sysvar program. slot u64 @0, unix_timestamp i64 @32. */
export function readClock(account: AccountSnapshot | null): ClockSnapshot {
  if (!account) throw new Error('RPC returned no Clock sysvar');
  if (account.owner !== SYSVAR_PROGRAM || account.data.length !== 40) {
    throw new Error('Clock sysvar account is malformed');
  }
  const view = new DataView(account.data.buffer, account.data.byteOffset, account.data.byteLength);
  return { slot: view.getBigUint64(0, true), unixTimestamp: view.getBigInt64(32, true) };
}

export const hex = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');

/** JSON.stringify replacer for RPC values, which Kit returns as bigint. */
export const bigintJson = (_key: string, value: unknown): unknown =>
  typeof value === 'bigint' ? value.toString() : value;

/**
 * An error message that is safe to print or hand to a model: URLs (which can carry
 * RPC or API tokens) are removed and the text is shortened.
 */
export function safeErrorMessage(error: unknown, maxLength = 300): string {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error';
  const redacted = message.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, '[url]');
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}
