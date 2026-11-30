// x402 v2 buyer primitive on the official SDK (@x402/core, @x402/svm). purchase()
// makes one unpaid GET, validates the 402 terms against developer-configured
// PaymentTerms, has exactly one validated option signed, checks that the signed
// transaction is that payment, sends it once and reports what is known. It never
// retries once a payment payload has been sent. Concepts recovered from the author's
// CoralOS x402 client (MIT).
//
// URL checks are hygiene, not SSRF protection: which hosts an agent may reach is the
// application's decision.
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  readLimitedText,
} from '@x402/core/http';
import { parsePaymentRequired } from '@x402/core/schemas';
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import {
  getPublicKeyFromAddress,
  isSignature,
  verifySignature,
  type Address,
  type TransactionSigner,
} from '@solana/kit';
import { decodeWireTransaction } from '../solana/message.ts';
import {
  checkHttpUrl,
  decodeBase64,
  deadline,
  isRecord,
  parseAddress,
  parseAmount,
  safeErrorMessage,
  type CallOptions,
} from '../solana/rpc.ts';
import { exactPaymentProblems } from './exact.ts';
import { checkTerms, checkTimeoutSeconds, type CheckedTerms, type PaymentTerms } from './terms.ts';

export {
  checkNetwork,
  checkTerms,
  DEVNET_USDC,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type CheckedTerms,
  type PaymentNetwork,
  type PaymentTerms,
} from './terms.ts';
export {
  verifySettlement,
  type SettlementCheck,
  type SettlementExpectation,
  type SettlementVerification,
} from './settlement.ts';

export const MAX_HEADER_BYTES = 16_384;
const MAX_BODY_BYTES = 1_048_576;
const PAYMENT_HEADER = /^(payment-|x-payment)/i;

export function checkResourceUrl(input: string | URL): URL {
  return checkHttpUrl(input, 'Resource URL');
}

/** True if `value` has no objects nested deeper than `depth`. Bounded recursion. */
function withinDepth(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return depth > 0 && Object.values(value).every((v) => withinDepth(v, depth - 1));
}

function rejectReason(option: PaymentRequirements, terms: CheckedTerms, payer: Address): string | null {
  if (option.scheme !== 'exact') return `unsupported scheme ${option.scheme}`;
  if (option.network !== terms.network) return `network ${option.network} is not ${terms.network}`;
  if (option.asset !== terms.asset) return `asset ${option.asset} is not ${terms.asset}`;
  if (option.payTo !== terms.payTo) return `recipient ${option.payTo} is not the expected ${terms.payTo}`;
  if (!withinDepth(option.extra, 3)) return 'extra is nested too deeply';
  try {
    const amount = parseAmount(option.amount, 'amount', { positive: true });
    if (amount > terms.maxAmount) return `amount ${amount} is above the maximum ${terms.maxAmount}`;
    if (parseAddress(option.extra?.feePayer, 'extra.feePayer') === payer) return 'fee payer is the buyer';
    checkTimeoutSeconds(option.maxTimeoutSeconds);
  } catch (error) {
    return safeErrorMessage(error);
  }
  return null;
}

/** Choose one acceptable option (the cheapest; the first on a tie). The result is a frozen copy. */
export function selectPaymentOption(
  required: PaymentRequired,
  terms: CheckedTerms,
  payer: Address,
): { selected: Readonly<PaymentRequirements> } | { reasons: string[] } {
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

// deepFreeze and canonical recurse only as deep as rejectReason allowed (extra at most 3 levels).
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

/** Structural equality of JSON values, ignoring key order. */
function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  const keys = Object.keys(value).sort();
  return Object.fromEntries(keys.map((key) => [key, canonical(value[key])]));
}

/** Produces a signed payment for the single option in `required.accepts`. */
export type CreatePayment = (required: PaymentRequired) => Promise<PaymentPayload>;

/**
 * Signs with the official exact SVM scheme. The SDK's own spend controls are set to
 * the same cap. The SDK fetches the mint and a blockhash from `rpcUrl`, or from the
 * network's public RPC; check that cluster matches `terms.network` (getClusterNetwork).
 */
export function svmPaymentCreator(
  signer: TransactionSigner,
  terms: CheckedTerms,
  rpcUrl?: string,
): CreatePayment {
  if (rpcUrl) checkHttpUrl(rpcUrl, 'RPC URL');
  const client = x402Client.fromConfig({
    schemes: [
      { network: terms.network, client: new ExactSvmScheme(signer, rpcUrl ? { rpcUrl } : undefined) },
    ],
    spendControls: {
      allowedAssets: [
        { network: terms.network, asset: terms.asset, maxAmountPerPayment: terms.maxAmount.toString() },
      ],
    },
  });
  return (required) => client.createPaymentPayload(required);
}

type Body = { body: string } | { bodyError: string } | Record<never, never>;

interface PaymentSent {
  /**
   * The PAYMENT-SIGNATURE header was sent to the resource server. That alone does not
   * mean a transaction was broadcast: only the facilitator does that.
   */
  paymentPayloadSent: true;
  terms: Readonly<PaymentRequirements>;
  /** Base64 wire transaction the buyer signed. Pass it to verifySettlement. */
  signedTransaction: string;
}

export type PurchaseResult =
  /** The first response was not 402. Nothing was signed. */
  | ({ status: 'no-payment-required'; paymentPayloadSent: false; httpStatus: number } & Body)
  /** Nothing was sent: no acceptable terms, a redirect, an unreachable server, or signing failed. */
  | {
      status: 'not-attempted';
      paymentPayloadSent: false;
      reason: string;
      httpStatus?: number;
      terms?: Readonly<PaymentRequirements>;
    }
  /** The server refused the payment and reported no transaction. */
  | (PaymentSent & { status: 'rejected'; httpStatus: number; reason: string; settlement?: SettleResponse })
  /** The server reported settlement and answered 2xx. Confirm with verifySettlement before relying on it. */
  | (PaymentSent & { status: 'settlement-reported'; httpStatus: number; settlement: SettleResponse } & Body)
  /** The server reported settlement but the resource request failed. */
  | (PaymentSent & {
      status: 'settlement-reported-resource-failed';
      httpStatus: number;
      settlement: SettleResponse;
      reason: string;
    })
  /** The outcome cannot be established. Do not pay again before checking on-chain. */
  | (PaymentSent & {
      status: 'unknown';
      reason: string;
      httpStatus?: number;
      settlement?: SettleResponse;
    } & Body);

export interface PurchaseOptions extends CallOptions {
  fetch?: typeof fetch;
  /** Extra request headers (for example Accept). Payment headers are refused. */
  headers?: Readonly<Record<string, string>>;
}

/**
 * Buy one GET resource. Each of the (at most two) requests has its own deadline from
 * `opts`. Request bodies and other methods are not supported, because the paid
 * request must repeat the unpaid one exactly.
 */
export async function purchase(
  resource: string | URL,
  termsInput: PaymentTerms,
  payerInput: unknown,
  createPayment: CreatePayment,
  opts: PurchaseOptions = {},
): Promise<PurchaseResult> {
  const url = checkResourceUrl(resource);
  const terms = checkTerms(termsInput);
  const payer = parseAddress(payerInput, 'payer');
  const extraHeaders = Object.entries(opts.headers ?? {});
  if (extraHeaders.some(([name]) => PAYMENT_HEADER.test(name))) {
    throw new TypeError('payment headers are set by purchase(), not by the caller');
  }
  const doFetch = opts.fetch ?? fetch;
  const request = (payment?: string) =>
    doFetch(url, {
      method: 'GET',
      headers: Object.fromEntries([...extraHeaders, ...(payment ? [['PAYMENT-SIGNATURE', payment]] : [])]),
      redirect: 'manual',
      signal: deadline(opts),
    });

  let first: Response;
  try {
    first = await request();
  } catch (error) {
    return {
      status: 'not-attempted',
      paymentPayloadSent: false,
      reason: `request failed: ${safeErrorMessage(error)}`,
    };
  }
  if (first.status >= 300 && first.status < 400) {
    await discard(first);
    return {
      status: 'not-attempted',
      paymentPayloadSent: false,
      httpStatus: first.status,
      reason: 'redirects are not followed',
    };
  }
  if (first.status !== 402) {
    return {
      status: 'no-payment-required',
      paymentPayloadSent: false,
      httpStatus: first.status,
      ...(await readBody(first)),
    };
  }
  await discard(first);

  const challenge = readChallenge(first, url);
  if ('reason' in challenge) {
    return { status: 'not-attempted', paymentPayloadSent: false, httpStatus: 402, reason: challenge.reason };
  }
  const { required } = challenge;
  const choice = selectPaymentOption(required, terms, payer);
  if (!('selected' in choice)) {
    return {
      status: 'not-attempted',
      paymentPayloadSent: false,
      httpStatus: 402,
      reason: choice.reasons.join('; '),
    };
  }
  const selected = choice.selected;

  let payload: PaymentPayload;
  try {
    // Only the validated option is passed on. Extensions are not supported and not forwarded.
    payload = await createPayment({
      x402Version: 2,
      resource: required.resource,
      accepts: [structuredClone(selected)],
    });
  } catch (error) {
    return {
      status: 'not-attempted',
      paymentPayloadSent: false,
      terms: selected,
      reason: `signing failed: ${safeErrorMessage(error)}`,
    };
  }
  const problems = await signedPaymentProblems(payload, selected, payer);
  if (problems.length) {
    return {
      status: 'not-attempted',
      paymentPayloadSent: false,
      terms: selected,
      reason: `signed payment does not match the validated terms: ${problems.join('; ')}`,
    };
  }
  const signedTransaction = payload.payload.transaction as string;

  let paid: Response;
  try {
    paid = await request(encodePaymentSignatureHeader(payload));
  } catch (error) {
    return {
      status: 'unknown',
      paymentPayloadSent: true,
      terms: selected,
      signedTransaction,
      reason: `no response after sending payment: ${safeErrorMessage(error)}`,
    };
  }
  const { settlement, error: settlementError } = readSettlement(paid);
  const sent = {
    paymentPayloadSent: true as const,
    terms: selected,
    signedTransaction,
    httpStatus: paid.status,
  };
  const reported =
    settlement !== undefined &&
    settlement.success &&
    settlement.network === terms.network &&
    isSignature(settlement.transaction);

  if (paid.ok) {
    const body = await readBody(paid);
    if (reported) return { ...sent, status: 'settlement-reported', settlement, ...body };
    return {
      ...sent,
      status: 'unknown',
      reason: settlementError ?? 'resource returned without a valid settlement response',
      ...(settlement ? { settlement } : {}),
      ...body,
    };
  }
  await discard(paid);
  if (reported) {
    return {
      ...sent,
      status: 'settlement-reported-resource-failed',
      settlement,
      reason: `server settled but answered HTTP ${paid.status}`,
    };
  }
  if (paid.status === 402 && !settlementError && !settlement?.transaction) {
    return {
      ...sent,
      status: 'rejected',
      reason: settlement?.errorReason ?? refusalReason(paid),
      ...(settlement ? { settlement } : {}),
    };
  }
  return {
    ...sent,
    status: 'unknown',
    reason: settlementError ?? settlement?.errorReason ?? `HTTP ${paid.status} after sending payment`,
    ...(settlement ? { settlement } : {}),
  };
}

function readChallenge(res: Response, url: URL): { required: PaymentRequired } | { reason: string } {
  const header = res.headers.get('PAYMENT-REQUIRED');
  if (!header) return { reason: '402 without a PAYMENT-REQUIRED header (x402 v2)' };
  if (header.length > MAX_HEADER_BYTES) return { reason: 'PAYMENT-REQUIRED header is too large' };
  let parsed: ReturnType<typeof parsePaymentRequired>;
  try {
    parsed = parsePaymentRequired(decodePaymentRequiredHeader(header));
  } catch {
    return { reason: 'PAYMENT-REQUIRED is not decodable' };
  }
  if (!parsed.success || parsed.data.x402Version !== 2) {
    return { reason: 'PAYMENT-REQUIRED is not a valid x402 v2 object' };
  }
  const required = parsed.data as PaymentRequired;
  if (!sameResource(required.resource.url, url)) {
    return { reason: 'the 402 describes a different resource than the one requested' };
  }
  return { required };
}

/** Host, path and query must match. The scheme may differ behind a TLS-terminating proxy. */
function sameResource(declared: string, requested: URL): boolean {
  try {
    const d = new URL(declared);
    return d.host === requested.host && d.pathname === requested.pathname && d.search === requested.search;
  } catch {
    return false;
  }
}

async function signedPaymentProblems(
  payload: PaymentPayload,
  selected: Readonly<PaymentRequirements>,
  payer: Address,
): Promise<string[]> {
  if (!isRecord(payload) || payload.x402Version !== 2 || !sameJson(payload.accepted, selected)) {
    return ['the payload does not carry the selected option'];
  }
  const wire = isRecord(payload.payload) ? payload.payload.transaction : undefined;
  if (typeof wire !== 'string' || wire.length > 8192) return ['the payload has no transaction'];
  try {
    const tx = decodeWireTransaction(decodeBase64(wire, 'payment transaction'));
    const problems = await exactPaymentProblems(tx.message, {
      payer,
      payTo: parseAddress(selected.payTo),
      asset: parseAddress(selected.asset),
      amount: BigInt(selected.amount),
      feePayer: parseAddress(selected.extra.feePayer),
    });
    const signature = tx.signatures[payer];
    if (
      !signature ||
      !(await verifySignature(await getPublicKeyFromAddress(payer), signature, tx.messageBytes))
    ) {
      problems.push('the buyer has not validly signed the transaction');
    }
    return problems;
  } catch (error) {
    return [safeErrorMessage(error)];
  }
}

function readSettlement(res: Response): { settlement?: SettleResponse; error?: string } {
  const header = res.headers.get('PAYMENT-RESPONSE');
  if (header === null) return {};
  if (header.length > MAX_HEADER_BYTES) return { error: 'PAYMENT-RESPONSE header is too large' };
  let d: unknown;
  try {
    d = decodePaymentResponseHeader(header);
  } catch {
    return { error: 'PAYMENT-RESPONSE is not decodable' };
  }
  if (
    !isRecord(d) ||
    typeof d.success !== 'boolean' ||
    typeof d.transaction !== 'string' ||
    typeof d.network !== 'string' ||
    !/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,64}$/.test(d.network)
  ) {
    return { error: 'PAYMENT-RESPONSE is malformed' };
  }
  return {
    settlement: {
      success: d.success,
      transaction: d.transaction.slice(0, 128),
      network: d.network as SettleResponse['network'],
      ...(typeof d.payer === 'string' ? { payer: d.payer.slice(0, 64) } : {}),
      ...(typeof d.errorReason === 'string' ? { errorReason: d.errorReason.slice(0, 200) } : {}),
    },
  };
}

/** The server's stated reason in a fresh 402 (the facilitator's invalidReason, for example). */
function refusalReason(res: Response): string {
  const header = res.headers.get('PAYMENT-REQUIRED') ?? '';
  if (header.length > MAX_HEADER_BYTES) return 'payment refused';
  try {
    const error: unknown = decodePaymentRequiredHeader(header).error;
    return typeof error === 'string' && error ? `payment refused: ${error.slice(0, 200)}` : 'payment refused';
  } catch {
    return 'payment refused';
  }
}

async function readBody(res: Response): Promise<{ body: string } | { bodyError: string }> {
  try {
    return { body: await readLimitedText(res, MAX_BODY_BYTES) };
  } catch (error) {
    return { bodyError: safeErrorMessage(error) };
  }
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // already consumed or closed
  }
}
