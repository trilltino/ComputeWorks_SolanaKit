// x402 v2 buyer primitive: request a developer-configured resource, validate the
// 402 terms against what the developer is prepared to pay, sign exactly one
// validated option, retry once, and report what happened. Never retries a payment.
//
// Concepts recovered from CoralOS packages/payment-runtime/src/rails/x402-client.ts
// (MIT, Solana Foundation). Defects not carried over:
// - the original picked a payment option, checked policy, then picked again while
//   building the transaction; here one frozen option is selected and the signed
//   payload must carry exactly that option;
// - amounts were Number(...) in human units; here they are integer base units;
// - the 402 body was trusted via a TypeScript cast; here it is schema-validated;
// - it used the legacy v1 X-PAYMENT headers and a custom payload; this uses the
//   official v2 SDK (@x402/core, @x402/svm) and its PAYMENT-* headers;
// - it accepted any non-empty proof; settlement here is only what the server
//   reports, and checkPaymentOnChain() verifies it independently.
// Spending limits, provider allowlists and budgets are left to the application.
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader, readLimitedText,
} from '@x402/core/http';
import { parsePaymentRequired } from '@x402/core/schemas';
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import { isSignature, type Address, type TransactionSigner } from '@solana/kit';
import { isRecord, parseAddress, parseBaseUnits, DEFAULT_TIMEOUT_MS, type SolanaRpc } from '../solana/rpc.ts';

export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const DEVNET_USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const MAX_BODY_BYTES = 1_048_576;

type Network = `${string}:${string}`;

/** What the buyer is prepared to pay. Configure this in code, not from model output. */
export interface PaymentTerms {
  network: string;
  /** SPL mint address. */
  asset: string;
  /** Expected recipient. Recommended: without it any recipient is accepted. */
  payTo?: string;
  /** Upper bound in the asset's base units, as an integer string. */
  maxAmount: string;
  allowMainnet?: boolean;
}

export interface CheckedTerms { network: Network; asset: Address; payTo?: Address; maxAmount: bigint }

export function checkTerms(terms: PaymentTerms): CheckedTerms {
  if (!/^solana:[1-9A-HJ-NP-Za-km-z]{32}$/.test(terms.network)) throw new TypeError('network must be a Solana CAIP-2 id');
  if (terms.network === SOLANA_MAINNET && !terms.allowMainnet) throw new Error('Mainnet payments need allowMainnet: true');
  const maxAmount = parseBaseUnits(terms.maxAmount, 'maxAmount');
  if (maxAmount === 0n) throw new RangeError('maxAmount must be positive');
  return {
    network: terms.network as Network,
    asset: parseAddress(terms.asset, 'asset'),
    ...(terms.payTo === undefined ? {} : { payTo: parseAddress(terms.payTo, 'payTo') }),
    maxAmount,
  };
}

/** Only https, or http to this machine; no embedded credentials. */
export function checkResourceUrl(input: string | URL): URL {
  const url = new URL(input);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('Resource URL must be https (or http on localhost)');
  if (url.username || url.password) throw new Error('Resource URL must not contain credentials');
  return url;
}

function rejectReason(option: PaymentRequirements, terms: CheckedTerms, payer: Address): string | null {
  if (option.scheme !== 'exact') return `unsupported scheme ${option.scheme}`;
  if (option.network !== terms.network) return `network ${option.network} is not ${terms.network}`;
  if (option.asset !== terms.asset) return `asset ${option.asset} is not ${terms.asset}`;
  let payTo: Address, amount: bigint, feePayer: Address;
  try {
    payTo = parseAddress(option.payTo, 'payTo');
    amount = parseBaseUnits(option.amount, 'amount');
    feePayer = parseAddress(option.extra?.feePayer, 'extra.feePayer');
  } catch (error) {
    return error instanceof Error ? error.message : 'invalid option';
  }
  if (terms.payTo && payTo !== terms.payTo) return `recipient ${payTo} is not the expected ${terms.payTo}`;
  if (amount === 0n || amount > terms.maxAmount) return `amount ${amount} is outside 1..${terms.maxAmount}`;
  if (feePayer === payer) return 'fee payer is the buyer';
  if (!Number.isInteger(option.maxTimeoutSeconds) || option.maxTimeoutSeconds < 1 || option.maxTimeoutSeconds > 3600) return 'invalid maxTimeoutSeconds';
  return null;
}

/** Choose one acceptable option (the cheapest). The result is frozen. */
export function selectPaymentOption(required: PaymentRequired, terms: CheckedTerms, payer: Address):
  { selected: Readonly<PaymentRequirements> } | { reasons: string[] } {
  const reasons: string[] = [];
  let best: PaymentRequirements | undefined;
  required.accepts.forEach((option, i) => {
    const reason = rejectReason(option, terms, payer);
    if (reason) reasons.push(`option ${i}: ${reason}`);
    else if (!best || BigInt(option.amount) < BigInt(best.amount)) best = option;
  });
  if (!best) return { reasons: reasons.length ? reasons : ['the server offered no payment options'] };
  return { selected: deepFreeze(structuredClone(best)) };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export function sameJson(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon)
    : isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

export type CreatePayment = (required: PaymentRequired) => Promise<PaymentPayload>;

/** Signs with the official exact SVM scheme. The SDK's own spend controls are set to the same cap. */
export function svmPaymentCreator(signer: TransactionSigner, terms: CheckedTerms, rpcUrl?: string): CreatePayment {
  const client = x402Client.fromConfig({
    schemes: [{ network: terms.network, client: new ExactSvmScheme(signer, rpcUrl ? { rpcUrl } : undefined) }],
    spendControls: { allowedAssets: [{ network: terms.network, asset: terms.asset, maxAmountPerPayment: terms.maxAmount.toString() }] },
  });
  return (required) => client.createPaymentPayload(required);
}

export type PurchaseStatus =
  | 'no-payment-required'     // the first response was not 402; nothing was signed
  | 'not-attempted'           // 402, but no acceptable terms or signing failed; nothing was sent
  | 'rejected'                // payment sent; the server refused it and reported no transaction
  | 'settled'                 // payment sent; server reported settlement and returned the resource
  | 'settled-resource-failed' // server reported settlement but the resource request failed
  | 'unknown';                // payment sent; outcome cannot be established. Do not retry blindly.

export interface PurchaseResult {
  status: PurchaseStatus;
  paymentSubmitted: boolean;
  reason?: string;
  httpStatus?: number;
  terms?: Readonly<PaymentRequirements>;
  settlement?: SettleResponse;
  body?: string;
}

export interface PurchaseOptions { fetch?: typeof fetch; timeoutMs?: number; init?: Omit<RequestInit, 'redirect' | 'signal'> }

function readSettlement(res: Response): SettleResponse | undefined {
  const header = res.headers.get('PAYMENT-RESPONSE');
  if (!header) return undefined;
  try {
    const decoded: unknown = decodePaymentResponseHeader(header);
    if (!isRecord(decoded) || typeof decoded.success !== 'boolean' || typeof decoded.transaction !== 'string' || typeof decoded.network !== 'string') return undefined;
    return decoded as SettleResponse;
  } catch {
    return undefined;
  }
}

/** The server's stated reason in a fresh 402 (the facilitator's invalidReason, for example). */
function refusalReason(res: Response): string {
  try {
    const error: unknown = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED') ?? '').error;
    return typeof error === 'string' && error ? `payment refused: ${error.slice(0, 200)}` : 'payment refused';
  } catch {
    return 'payment refused';
  }
}

export async function purchase(resource: string | URL, termsInput: PaymentTerms, payer: Address, createPayment: CreatePayment,
  opts: PurchaseOptions = {}): Promise<PurchaseResult> {
  const url = checkResourceUrl(resource);
  const terms = checkTerms(termsInput);
  const doFetch = opts.fetch ?? fetch;
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const request = (headers: Record<string, string> = {}) => doFetch(url, {
    ...opts.init,
    headers: { ...Object.fromEntries(new Headers(opts.init?.headers)), ...headers },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeout),
  });

  const first = await request();
  if (first.status !== 402) {
    if (first.status >= 300 && first.status < 400) return { status: 'not-attempted', paymentSubmitted: false, httpStatus: first.status, reason: 'redirects are not followed' };
    return { status: 'no-payment-required', paymentSubmitted: false, httpStatus: first.status, body: await readLimitedText(first, MAX_BODY_BYTES) };
  }

  let required: PaymentRequired;
  try {
    const header = first.headers.get('PAYMENT-REQUIRED');
    if (!header) throw new Error('402 without a PAYMENT-REQUIRED header (x402 v2)');
    const parsed = parsePaymentRequired(decodePaymentRequiredHeader(header));
    if (!parsed.success || parsed.data.x402Version !== 2) throw new Error('PAYMENT-REQUIRED is not a valid x402 v2 object');
    required = parsed.data as PaymentRequired;
  } catch (error) {
    return { status: 'not-attempted', paymentSubmitted: false, httpStatus: 402, reason: error instanceof Error ? error.message : 'invalid 402' };
  }

  const choice = selectPaymentOption(required, terms, payer);
  if (!('selected' in choice)) return { status: 'not-attempted', paymentSubmitted: false, httpStatus: 402, reason: choice.reasons.join('; ') };
  const selected = choice.selected;

  let payload: PaymentPayload;
  try {
    payload = await createPayment({ ...required, accepts: [structuredClone(selected)] });
  } catch (error) {
    return { status: 'not-attempted', paymentSubmitted: false, terms: selected, reason: `signing failed: ${error instanceof Error ? error.message : 'unknown'}` };
  }
  if (payload.x402Version !== 2 || !sameJson(payload.accepted, selected)) {
    return { status: 'not-attempted', paymentSubmitted: false, terms: selected, reason: 'signed payload does not carry the validated terms' };
  }

  let paid: Response;
  try {
    paid = await request({ 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) });
  } catch (error) {
    return { status: 'unknown', paymentSubmitted: true, terms: selected, reason: `no response after sending payment: ${error instanceof Error ? error.message : 'unknown'}` };
  }
  const settlement = readSettlement(paid);
  const base = { paymentSubmitted: true, httpStatus: paid.status, terms: selected, ...(settlement ? { settlement } : {}) };
  const settled = settlement?.success === true && settlement.network === terms.network && isSignature(settlement.transaction);

  if (paid.ok) {
    const body = await readLimitedText(paid, MAX_BODY_BYTES);
    return settled ? { ...base, status: 'settled', body } : { ...base, status: 'unknown', body, reason: 'resource returned without a valid settlement response' };
  }
  if (settled) return { ...base, status: 'settled-resource-failed', reason: `server settled but answered HTTP ${paid.status}` };
  if (paid.status === 402 && !settlement?.transaction) return { ...base, status: 'rejected', reason: settlement?.errorReason ?? refusalReason(paid) };
  return { ...base, status: 'unknown', reason: settlement?.errorReason ?? `HTTP ${paid.status} after sending payment` };
}

export interface OnChainPaymentCheck { ok: boolean; checks: { name: string; ok: boolean; detail: string }[] }

/**
 * Independently check a reported settlement on-chain: the transaction succeeded, the
 * recipient's balance of `asset` rose by exactly `amount`, and the payer's fell by it.
 * This shows a payment happened; it says nothing about what the server delivered.
 */
export async function checkPaymentOnChain(rpc: SolanaRpc, signature: string, expected: { payer: string; payTo: string; asset: string; amount: string }): Promise<OnChainPaymentCheck> {
  if (!isSignature(signature)) throw new TypeError('invalid transaction signature');
  const amount = parseBaseUnits(expected.amount);
  const tx = await rpc.getTransaction(signature, { commitment: 'confirmed', encoding: 'json', maxSupportedTransactionVersion: 1 })
    .send({ abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
  const checks: OnChainPaymentCheck['checks'] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  if (!tx || !tx.meta) {
    add('transaction found', false, 'not found at confirmed commitment');
    return { ok: false, checks };
  }
  add('transaction succeeded', tx.meta.err === null, tx.meta.err === null ? 'meta.err is null'
    : JSON.stringify(tx.meta.err, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
  const delta = (owner: string): bigint => {
    let total = 0n;
    for (const b of tx.meta?.postTokenBalances ?? []) if (b.owner === owner && b.mint === expected.asset) total += BigInt(b.uiTokenAmount.amount);
    for (const b of tx.meta?.preTokenBalances ?? []) if (b.owner === owner && b.mint === expected.asset) total -= BigInt(b.uiTokenAmount.amount);
    return total;
  };
  const received = delta(expected.payTo);
  const sent = delta(expected.payer);
  add('recipient received amount', received === amount, `recipient delta ${received}, expected ${amount}`);
  add('payer paid amount', sent === -amount, `payer delta ${sent}, expected -${amount}`);
  return { ok: checks.every((c) => c.ok), checks };
}
