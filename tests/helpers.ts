// Deterministic test doubles. fakeRpc is a real Solana Kit RPC client over an
// in-memory transport, so Kit's own request/response handling runs in tests.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AccountRole,
  appendTransactionMessageInstructions,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit';
import { TOKEN_PROGRAMS } from '../solana/balances.ts';
import { associatedTokenAddress, COMPUTE_BUDGET_PROGRAM, MEMO_PROGRAM } from '../x402/exact.ts';

export type Handler = (params: unknown[], signal?: AbortSignal) => unknown;
export type Call = { method: string; params: unknown[] };

export function fakeRpc(handlers: Record<string, Handler>, calls: Call[] = []) {
  return createSolanaRpcFromTransport(
    async <T>({ payload, signal }: { payload: unknown; signal?: AbortSignal }): Promise<T> => {
      signal?.throwIfAborted();
      const { id, method, params } = payload as { id: number; method: string; params: unknown[] };
      calls.push({ method, params });
      const handler = handlers[method];
      if (!handler) throw new Error(`unexpected RPC ${method}`);
      return { jsonrpc: '2.0', id, result: await handler(params, signal) } as T;
    },
  );
}

export const filled = (byte: number, length = 32): Uint8Array => new Uint8Array(length).fill(byte);
export const addressOf = (bytes: Uint8Array): Address => getAddressDecoder().decode(bytes);
export const b64 = (bytes: Uint8Array): [string, 'base64'] => [
  Buffer.from(bytes).toString('base64'),
  'base64',
];
export const SYSVAR = 'Sysvar1111111111111111111111111111111111111';

/** Clock sysvar bytes for a given slot and unix time. */
export function clockBytes(slot: bigint, unix: bigint): Uint8Array {
  const d = new Uint8Array(40);
  const v = new DataView(d.buffer);
  v.setBigUint64(0, slot, true);
  v.setBigInt64(32, unix, true);
  return d;
}

export const account = (owner: string, data: Uint8Array) => ({
  owner,
  data: b64(data),
  executable: false,
  lamports: 1n,
  rentEpoch: 0n,
  space: BigInt(data.length),
});

/** Resolves after `ms`, or rejects when `signal` aborts. */
export const delay = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });

export const BLOCKHASH = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi' as Blockhash;

export interface FetchCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect: RequestRedirect | undefined;
  credentials: RequestCredentials | undefined;
  signal: AbortSignal | undefined;
}

/** An injected fetch that records each request and answers from `handler`; it opens no socket. */
export function stubFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
  calls: FetchCall[] = [],
): typeof fetch {
  return async (input, init) => {
    init?.signal?.throwIfAborted();
    const call: FetchCall = {
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === 'string' ? init.body : null,
      redirect: init?.redirect,
      credentials: init?.credentials,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    return handler(call);
  };
}

export const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** A packed 154-byte V2 attested-signer record (confidential-compute/accounts.ts layout). */
export function attestedSignerRecord(o: {
  signer: Address;
  bump: number;
  platform?: number;
  measurement?: Uint8Array;
  registeredSlot?: bigint;
  expiresSlot?: bigint;
  expiresUnix?: bigint;
}): Uint8Array {
  const data = new Uint8Array(154);
  data.set([43, 255, 114, 40, 233, 28, 127, 238]);
  data.set(getAddressEncoder().encode(o.signer), 8);
  data[40] = o.platform ?? 1;
  data.set(o.measurement ?? filled(9, 48), 41);
  const view = new DataView(data.buffer);
  view.setBigUint64(129, o.registeredSlot ?? 100n, true);
  view.setBigUint64(137, o.expiresSlot ?? 1000n, true);
  data[145] = o.bump;
  view.setBigInt64(146, o.expiresUnix ?? 2000n, true);
  return data;
}

/** An HTTP failure a test injects instead of a JSON-RPC answer. */
export interface HttpFailure {
  status: number;
  headers?: Record<string, string>;
}

/**
 * A minimal JSON-RPC server on 127.0.0.1, for code that builds its own RPC client from a
 * URL (createRpc, the x402 SDK). `intercept` may answer a call with an HTTP failure instead.
 */
export async function rpcServer(
  handlers: Record<string, (params: unknown[]) => unknown>,
  intercept: (method: string) => HttpFailure | undefined = () => undefined,
) {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      const failure = intercept(method);
      if (failure) {
        response.writeHead(failure.status, failure.headers ?? {});
        response.end();
        return;
      }
      const handler = handlers[method];
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          handler
            ? { jsonrpc: '2.0', id, result: handler(params) }
            : { jsonrpc: '2.0', id, error: { code: -32601, message: method } },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** SPL Token mint account bytes (82): no authorities, given decimals, initialised. */
export function mintBytes(decimals: number): Uint8Array {
  const d = new Uint8Array(82);
  d[44] = decimals;
  d[45] = 1;
  return d;
}

export interface PaymentTx {
  /** Base64 wire transaction signed by the buyer only (what the buyer sends). */
  buyerSigned: string;
  /** The same message also signed by the fee payer (what lands on-chain). */
  landed: string;
  /** Fee payer's signature: the transaction id. */
  signature: string;
}

/** An x402 exact payment transaction built the way @x402/svm builds one, with optional deviations. */
export async function paymentTx(o: {
  payer: KeyPairSigner;
  feePayer: KeyPairSigner;
  payTo: Address;
  mint: Address;
  amount: bigint;
  destinationOwner?: Address;
  sourceOwner?: Address;
  extra?: Instruction[];
  omitPayerSignature?: boolean;
}): Promise<PaymentTx> {
  const program = TOKEN_PROGRAMS['spl-token'];
  const source = await associatedTokenAddress(o.sourceOwner ?? o.payer.address, o.mint, program);
  const destination = await associatedTokenAddress(o.destinationOwner ?? o.payTo, o.mint, program);
  const data = new Uint8Array(10);
  data[0] = 12;
  new DataView(data.buffer).setBigUint64(1, o.amount, true);
  data[9] = 6;
  const authority = o.omitPayerSignature
    ? { address: o.payer.address, role: AccountRole.READONLY }
    : { address: o.payer.address, role: AccountRole.READONLY_SIGNER, signer: o.payer };
  const transfer: Instruction = {
    programAddress: program,
    accounts: [
      { address: source, role: AccountRole.WRITABLE },
      { address: o.mint, role: AccountRole.READONLY },
      { address: destination, role: AccountRole.WRITABLE },
      authority,
    ],
    data,
  };
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(o.feePayer.address, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 100n }, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          { programAddress: COMPUTE_BUDGET_PROGRAM, data: Uint8Array.of(2, 0x40, 0x0d, 0x03, 0x00) },
          transfer,
          { programAddress: MEMO_PROGRAM, data: new TextEncoder().encode('0123456789abcdef') },
          ...(o.extra ?? []),
        ],
        m,
      ),
  );
  const buyer = await partiallySignTransactionMessageWithSigners(message);
  const landed = await partiallySignTransaction([o.feePayer.keyPair], buyer);
  const feePayerSignature = landed.signatures[o.feePayer.address];
  if (!feePayerSignature) throw new Error('fee payer did not sign');
  return {
    buyerSigned: getBase64EncodedWireTransaction(buyer),
    landed: getBase64EncodedWireTransaction(landed),
    signature: getBase58Decoder().decode(feePayerSignature),
  };
}
