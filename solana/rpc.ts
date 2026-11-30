// Shared RPC configuration and input validation. Every primitive takes an `rpc`
// argument, so callers choose the cluster and tests inject a transport.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  address,
  createDefaultRpcTransport,
  createSolanaRpcFromTransport,
  isSolanaError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  type Address,
  type Commitment,
  type RpcTransport,
} from '@solana/kit';
import { getSysvarClockDecoder, SYSVAR_CLOCK_ADDRESS } from '@solana/sysvars';

export const DEVNET_RPC_URL = 'https://api.devnet.solana.com';

/** CAIP-2 identifiers: "solana:" + the first 32 characters of the genesis hash. */
export const SOLANA_NETWORKS = {
  devnet: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  testnet: 'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z',
  mainnet: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
} as const;

export const CLOCK_SYSVAR = SYSVAR_CLOCK_ADDRESS;
export const U64_MAX = 2n ** 64n - 1n;
const SYSVAR_PROGRAM = address('Sysvar1111111111111111111111111111111111111');
const CLOCK_DECODER = getSysvarClockDecoder();
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 600_000;

// Read-only methods are retried on rate limiting and gateway errors. Anything that
// changes state (sendTransaction) is never retried.
const RETRYABLE_METHODS: ReadonlySet<string> = new Set([
  'getAccountInfo',
  'getBalance',
  'getBlockHeight',
  'getGenesisHash',
  'getLatestBlockhash',
  'getMultipleAccounts',
  'getSignatureStatuses',
  'getTokenAccountsByOwner',
  'getTransaction',
  'getVersion',
]);
const RETRYABLE_HTTP_STATUS: ReadonlySet<number> = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 5_000;

export type SolanaRpc = ReturnType<typeof createRpc>;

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
export function parseHttpUrl(input: string | URL, label: string): URL {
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

/**
 * Devnet unless a URL is given; never falls back to mainnet. Read-only calls that
 * meet HTTP 429, 502, 503 or 504 are retried up to twice, honouring Retry-After
 * (capped at 5 s) and the caller's deadline.
 */
export function createRpc(url?: string) {
  const endpoint = url ? parseHttpUrl(url, 'RPC URL').href : DEVNET_RPC_URL;
  return createSolanaRpcFromTransport(withReadRetries(createDefaultRpcTransport({ url: endpoint })));
}

function withReadRetries(transport: RpcTransport): RpcTransport {
  return async <TResponse>(config: Parameters<RpcTransport>[0]) => {
    const method = (config.payload as { method?: unknown } | null)?.method;
    for (let attempt = 1; ; attempt++) {
      try {
        return await transport<TResponse>(config);
      } catch (error) {
        const retryable =
          attempt < MAX_ATTEMPTS &&
          typeof method === 'string' &&
          RETRYABLE_METHODS.has(method) &&
          isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) &&
          RETRYABLE_HTTP_STATUS.has(error.context.statusCode);
        if (!retryable) throw error;
        await sleep(retryDelayMs(error.context.headers, attempt), undefined, { signal: config.signal });
      }
    }
  };
}

function retryDelayMs(headers: Headers, attempt: number): number {
  const retryAfter = headers.get('retry-after');
  const seconds = retryAfter === null ? NaN : Number(retryAfter);
  const requested = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 250 * 2 ** attempt;
  return Math.min(requested, MAX_RETRY_DELAY_MS);
}

/** One AbortSignal for a call: the caller's signal, if any, plus a validated timeout. */
export function deadlineSignal(options: CallOptions = {}): AbortSignal {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
}

/**
 * The CAIP-2 network of the cluster behind `rpc`, from its genesis hash. One RPC call.
 * A Surfpool simulator reports the genesis hash of the cluster it forks: use
 * getClusterIdentity to tell it apart.
 */
export async function getClusterNetwork(rpc: SolanaRpc, options: CallOptions = {}): Promise<string> {
  const genesisHash = await rpc.getGenesisHash().send({ abortSignal: deadlineSignal(options) });
  return `solana:${genesisHash.slice(0, 32)}`;
}

export interface ClusterIdentity {
  /** CAIP-2 network from the genesis hash. */
  network: string;
  /**
   * 'surfnet' when getVersion reports `surfnet-version`: a Surfpool simulator (pay.sh's
   * sandbox is one) that forks mainnet, keeps mainnet's genesis hash and mints, and issues
   * blockhashes starting with SURFNETxSAFEHASH. It is not the real cluster.
   */
  simulator: 'surfnet' | null;
}

/** Network and simulator status of the cluster behind `rpc`. Two RPC calls with one deadline. */
export async function getClusterIdentity(
  rpc: SolanaRpc,
  options: CallOptions = {},
): Promise<ClusterIdentity> {
  const abortSignal = deadlineSignal(options);
  const [genesisHash, version] = await Promise.all([
    rpc.getGenesisHash().send({ abortSignal }),
    rpc.getVersion().send({ abortSignal }),
  ]);
  const reported: unknown = version; // Kit's type omits fields a simulator adds
  const surfnet = isRecord(reported) && typeof reported['surfnet-version'] === 'string';
  return { network: `solana:${genesisHash.slice(0, 32)}`, simulator: surfnet ? 'surfnet' : null };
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
export function decodeAccountData(data: unknown, label = 'account data'): Uint8Array {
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

/** Clock sysvar decoded by the official fixed-size codec, and owned by the sysvar program. */
export function decodeClock(account: AccountSnapshot | null): ClockSnapshot {
  if (!account) throw new Error('RPC returned no Clock sysvar');
  if (account.owner !== SYSVAR_PROGRAM || account.data.length !== CLOCK_DECODER.fixedSize) {
    throw new Error('Clock sysvar account is malformed');
  }
  const clock = CLOCK_DECODER.decode(account.data);
  return { slot: clock.slot, unixTimestamp: clock.unixTimestamp };
}

/** Read at most `limit` bytes of a response body as strict UTF-8, cancelling the stream if it is larger. */
export async function readLimitedText(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit) {
    await response.body?.cancel();
    throw new Error(`response is larger than ${limit} bytes`);
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`response is larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

export const toHex = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');

/** JSON.stringify replacer for RPC values, which Kit returns as bigint. */
export const jsonBigintReplacer = (_key: string, value: unknown): unknown =>
  typeof value === 'bigint' ? value.toString() : value;

const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi;
const AUTH_SCHEME_PATTERN = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_PARAMETER_PATTERN =
  /\b(api[-_]?key|access[-_]?token|token|secret|password|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi;

/**
 * A message that is safer to print or hand to a model. RPC transport errors become
 * their HTTP status; URLs, bearer tokens and key=value secrets are removed; the text is
 * shortened. Redaction cannot recognise every secret, so never put credentials in
 * error messages of your own.
 */
export function safeErrorMessage(error: unknown, maxLength = 300): string {
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    return `RPC request failed with HTTP ${error.context.statusCode}`;
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return 'request timed out or was cancelled';
  }
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error';
  const redacted = message
    .replace(URL_PATTERN, '[url]')
    .replace(AUTH_SCHEME_PATTERN, '$1 [redacted]')
    .replace(SECRET_PARAMETER_PATTERN, '$1$2[redacted]');
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}
