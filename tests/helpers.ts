// Deterministic test doubles. fakeRpc is a real Solana Kit RPC client over an
// in-memory transport, so Kit's own request/response handling runs in tests.
import { createSolanaRpcFromTransport, getAddressDecoder, type Address } from '@solana/kit';

export type Handler = (params: unknown[]) => unknown;

export function fakeRpc(handlers: Record<string, Handler>, calls: { method: string; params: unknown[] }[] = []) {
  return createSolanaRpcFromTransport(async <T>({ payload }: { payload: unknown }): Promise<T> => {
    const { id, method, params } = payload as { id: number; method: string; params: unknown[] };
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected RPC ${method}`);
    return { jsonrpc: '2.0', id, result: await handler(params) } as T;
  });
}

export const filled = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);
export const addressOf = (bytes: Uint8Array): Address => getAddressDecoder().decode(bytes);
export const b64 = (bytes: Uint8Array): [string, 'base64'] => [Buffer.from(bytes).toString('base64'), 'base64'];

/** Clock sysvar bytes for a given slot and unix time. */
export function clockBytes(slot: bigint, unix: bigint): Uint8Array {
  const d = new Uint8Array(40);
  const v = new DataView(d.buffer);
  v.setBigUint64(0, slot, true);
  v.setBigInt64(32, unix, true);
  return d;
}

export const account = (owner: string, data: Uint8Array) => ({ owner, data: b64(data), executable: false, lamports: 1n, rentEpoch: 0n, space: BigInt(data.length) });
