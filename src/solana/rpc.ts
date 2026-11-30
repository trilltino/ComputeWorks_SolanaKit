// Shared RPC, address and amount helpers. Every module takes an `rpc` argument
// so tests can inject a deterministic transport and examples can point at any
// cluster. Devnet is the default.
import { address, createSolanaRpc, type Address } from '@solana/kit';

export const DEVNET_RPC_URL = 'https://api.devnet.solana.com';
export const CLOCK_SYSVAR = address('SysvarC1ock11111111111111111111111111111111');
export const DEFAULT_TIMEOUT_MS = 15_000;

export type SolanaRpc = ReturnType<typeof createSolanaRpc>;

export function createRpc(url: string = process.env.SOLANA_RPC_URL || DEVNET_RPC_URL): SolanaRpc {
  return createSolanaRpc(url);
}

/** Parse with the SDK: the string must be base58 and decode to exactly 32 bytes. */
export function parseAddress(value: unknown, label = 'address'): Address {
  if (typeof value !== 'string') throw new TypeError(`${label} must be a base58 string`);
  try {
    return address(value);
  } catch {
    throw new TypeError(`${label} is not a valid Solana address`);
  }
}

const BASE_UNITS = /^(0|[1-9][0-9]*)$/;

/** Exact token or lamport amount as a non-negative integer string. */
export function parseBaseUnits(value: unknown, label = 'amount'): bigint {
  if (typeof value !== 'string' || !BASE_UNITS.test(value) || value.length > 39) {
    throw new TypeError(`${label} must be a non-negative integer string in base units`);
  }
  return BigInt(value);
}

/** Exact decimal string for `amount * 10^-decimals`; no floating point. */
export function formatUnits(amount: bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new RangeError('decimals must be 0..255');
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface ClockSnapshot { slot: bigint; unixTimestamp: bigint }

/** Clock sysvar: slot u64 @0, epoch_start_timestamp i64 @8, epoch u64 @16, leader_schedule_epoch u64 @24, unix_timestamp i64 @32. */
export function decodeClock(data: Uint8Array): ClockSnapshot {
  if (data.length < 40) throw new Error('Clock sysvar data is too short');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return { slot: view.getBigUint64(0, true), unixTimestamp: view.getBigInt64(32, true) };
}

export function base64Bytes(data: unknown): Uint8Array {
  if (!Array.isArray(data) || typeof data[0] !== 'string' || data[1] !== 'base64') throw new Error('Expected base64 account data');
  return Uint8Array.from(Buffer.from(data[0], 'base64'));
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
