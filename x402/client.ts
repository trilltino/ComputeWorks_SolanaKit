// Safe x402 v2 buyer flow on the official SDK, adapted from CoralOS (MIT).
// Terms are operator-configured; paid requests are sent once and never retried blindly.
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
  readLimitedText,
} from '@x402/core/http';
import { parsePaymentRequired } from '@x402/core/schemas';
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from '@x402/core/types';
import {
  appendPaymentIdentifierToExtensions,
  generatePaymentId,
  isPaymentIdentifierExtension,
  PAYMENT_IDENTIFIER,
} from '@x402/extensions/payment-identifier';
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
  decodeBase64,
  deadlineSignal,
  isRecord,
  parseAddress,
  parseAmount,
  parseHttpUrl,
  safeErrorMessage,
  type CallOptions,
} from '../solana/rpc.ts';
import { exactPaymentProblems } from './exact.ts';
import {
  parsePaymentTerms,
  parseTimeoutSeconds,
  type PaymentTerms,
  type ValidatedPaymentTerms,
} from './terms.ts';

export {
  parsePaymentTerms,
  DEVNET_USDC,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type PaymentTerms,
  type ValidatedPaymentTerms,
} from './terms.ts';
export {
  verifySettlement,
  type SettlementCheck,
  type SettlementExpectation,
  type SettlementVerification,
} from './settlement.ts';

const MAX_HEADER_BYTES = 16_384;
const MAX_BODY_BYTES = 1_048_576;
const PAYMENT_HEADER = /^(payment-|x-payment)/i;

// Informational extensions do not affect signing; unknown extensions are refused.
// payment-identifier receives an idempotency id.
const INFORMATIONAL_EXTENSIONS: ReadonlySet<string> = new Set([
  'bazaar',
  'builder-code',
  'offer-receipt',
  'sign-in-with-x',
]);

export type PaymentSigner = (required: PaymentRequired) => Promise<PaymentPayload>;

interface PaymentSent {
  /** Sending the header does not prove the facilitator broadcast the transaction. */
  paymentPayloadSent: true;
  terms: Readonly<PaymentRequirements>;
  signedTransaction: string;
  paymentId?: string;
}

type ResponseBody = { body: string } | { bodyError: string } | Record<never, never>;

export type PurchaseResult =
  /** The first response was not 402. Nothing was signed. */
  | ({ status: 'no-payment-required'; paymentPayloadSent: false; httpStatus: number } & ResponseBody)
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
  | (PaymentSent & {
      status: 'settlement-reported';
      httpStatus: number;
      settlement: SettleResponse;
    } & ResponseBody)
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
    } & ResponseBody);

export interface PurchaseOptions extends CallOptions {
  fetch?: typeof fetch;
  /** Extra request headers (for example Accept). Payment headers are refused. */
  headers?: Readonly<Record<string, string>>;
}

export interface OfferEvaluation {
  index: number;
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  verdict: 'acceptable' | 'refused' | 'not-evaluated';
  reason?: string;
}

export type PaymentChallenge =
  /** The resource answered without asking for payment. */
  | { kind: 'no-payment-required'; httpStatus: number }
  /** A redirect, a non-x402 protocol such as MPP, or a malformed or mismatched 402. */
  | { kind: 'refused'; httpStatus: number; reason: string }
  | {
      kind: 'x402';
      httpStatus: 402;
      resource: string;
      extensions: string[];
      /** Why purchase() would refuse the declared extensions, or null. */
      extensionProblem: string | null;
      offers: OfferEvaluation[];
      /** The offer purchase() would sign (cheapest acceptable), or null. */
      selectedIndex: number | null;
    };

export interface InspectOptions extends PurchaseOptions {
  /** Evaluate each offer against these terms. Nothing is signed either way. */
  terms?: PaymentTerms;
  /** The buyer, so offers whose fee payer is the buyer are refused as purchase() would. */
  payer?: string;
}

/** Inspect one unpaid challenge against local terms without signing. */
export async function inspectPaymentChallenge(
  resource: string | URL,
  options: InspectOptions = {},
): Promise<PaymentChallenge> {
  const url = parseHttpUrl(resource, 'Resource URL');
  const terms = options.terms ? parsePaymentTerms(options.terms) : null;
  const payer = options.payer === undefined ? null : parseAddress(options.payer, 'payer');
  const headers = Object.entries(options.headers ?? {});
  if (headers.some(([name]) => PAYMENT_HEADER.test(name))) {
    throw new TypeError('payment headers are not sent when inspecting');
  }
  const response = await (options.fetch ?? fetch)(url, {
    method: 'GET',
    headers: Object.fromEntries(headers),
    redirect: 'manual',
    signal: deadlineSignal(options),
  });
  await discard(response);
  if (response.status >= 300 && response.status < 400) {
    return { kind: 'refused', httpStatus: response.status, reason: 'redirects are not followed' };
  }
  if (response.status !== 402) return { kind: 'no-payment-required', httpStatus: response.status };
  const challenge = readChallenge(response, url);
  if ('reason' in challenge) return { kind: 'refused', httpStatus: 402, reason: challenge.reason };
  const { required } = challenge;
  const offers = required.accepts.map((option, index): OfferEvaluation => {
    const reason = terms ? rejectReason(option, terms, payer) : null;
    return {
      index,
      scheme: option.scheme.slice(0, 64),
      network: option.network.slice(0, 128),
      asset: option.asset.slice(0, 128),
      amount: option.amount.slice(0, 32),
      payTo: option.payTo.slice(0, 128),
      verdict: terms === null ? 'not-evaluated' : reason === null ? 'acceptable' : 'refused',
      ...(reason === null ? {} : { reason }),
    };
  });
  const problem = extensionProblem(required.extensions);
  // purchase() refuses before selecting when an extension is unsupported.
  const selection = terms && problem === null ? selectPaymentOption(required, terms, payer) : null;
  return {
    kind: 'x402',
    httpStatus: 402,
    resource: required.resource.url.slice(0, 2048),
    extensions: Object.keys(required.extensions ?? {}).map((name) => name.slice(0, 64)),
    extensionProblem: problem,
    offers,
    selectedIndex:
      selection && 'selected' in selection
        ? required.accepts.findIndex((o) => sameJson(o, selection.selected))
        : null,
  };
}

/** Choose the cheapest acceptable option and return a frozen copy. */
export function selectPaymentOption(
  required: PaymentRequired,
  terms: ValidatedPaymentTerms,
  payer: Address | null,
): { selected: Readonly<PaymentRequirements> } | { reasons: string[] } {
  const reasons: string[] = [];
  let best: PaymentRequirements | undefined;
  required.accepts.forEach((option, index) => {
    const reason = rejectReason(option, terms, payer);
    if (reason) reasons.push(`option ${index}: ${reason}`);
    else if (!best || BigInt(option.amount) < BigInt(best.amount)) best = option;
  });
  if (!best) return { reasons: reasons.length > 0 ? reasons : ['the server offered no payment options'] };
  return { selected: deepFreeze(structuredClone(best)) };
}

/** Create an exact SVM signer with matching SDK spend controls. */
export function createSvmPaymentSigner(
  signer: TransactionSigner,
  terms: ValidatedPaymentTerms,
  rpcUrl?: string,
): PaymentSigner {
  if (rpcUrl) parseHttpUrl(rpcUrl, 'RPC URL');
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

/** Buy one GET resource; the paid request repeats the unpaid request exactly. */
export async function purchase(
  resource: string | URL,
  termsInput: PaymentTerms,
  payerInput: unknown,
  paymentSigner: PaymentSigner,
  options: PurchaseOptions = {},
): Promise<PurchaseResult> {
  const url = parseHttpUrl(resource, 'Resource URL');
  const terms = parsePaymentTerms(termsInput);
  const payer = parseAddress(payerInput, 'payer');
  const extraHeaders = Object.entries(options.headers ?? {});
  if (extraHeaders.some(([name]) => PAYMENT_HEADER.test(name))) {
    throw new TypeError('payment headers are set by purchase(), not by the caller');
  }
  const send = (paymentHeader?: string) =>
    (options.fetch ?? fetch)(url, {
      method: 'GET',
      headers: Object.fromEntries([
        ...extraHeaders,
        ...(paymentHeader ? [['PAYMENT-SIGNATURE', paymentHeader]] : []),
      ]),
      redirect: 'manual',
      signal: deadlineSignal(options),
    });
  const notAttempted = (
    reason: string,
    extra: { httpStatus?: number; terms?: Readonly<PaymentRequirements> } = {},
  ) => ({ status: 'not-attempted', paymentPayloadSent: false, reason, ...extra }) as const;

  let first: Response;
  try {
    first = await send();
  } catch (error) {
    return notAttempted(`request failed: ${safeErrorMessage(error)}`);
  }
  if (first.status >= 300 && first.status < 400) {
    await discard(first);
    return notAttempted('redirects are not followed', { httpStatus: first.status });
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
  if ('reason' in challenge) return notAttempted(challenge.reason, { httpStatus: 402 });
  const { required } = challenge;
  const extensions = answerExtensions(required.extensions);
  if ('reason' in extensions) return notAttempted(extensions.reason, { httpStatus: 402 });
  const choice = selectPaymentOption(required, terms, payer);
  if (!('selected' in choice)) return notAttempted(choice.reasons.join('; '), { httpStatus: 402 });
  const selected = choice.selected;

  let signedPayload: PaymentPayload;
  try {
    // Only the validated option is passed to the signer; extensions are answered here.
    signedPayload = await paymentSigner({
      x402Version: 2,
      resource: required.resource,
      accepts: [structuredClone(selected)],
    });
  } catch (error) {
    return notAttempted(`signing failed: ${safeErrorMessage(error)}`, { terms: selected });
  }
  const problems = await signedPaymentProblems(signedPayload, selected, payer);
  if (problems.length > 0) {
    return notAttempted(`signed payment does not match the validated terms: ${problems.join('; ')}`, {
      terms: selected,
    });
  }
  const payload: PaymentPayload =
    Object.keys(extensions.answers).length > 0
      ? { ...signedPayload, extensions: extensions.answers }
      : signedPayload;
  const sent = {
    paymentPayloadSent: true as const,
    terms: selected,
    signedTransaction: signedPayload.payload.transaction as string,
    ...(extensions.paymentId ? { paymentId: extensions.paymentId } : {}),
  };

  let paid: Response;
  try {
    paid = await send(encodePaymentSignatureHeader(payload));
  } catch (error) {
    return {
      ...sent,
      status: 'unknown',
      reason: `no response after sending payment: ${safeErrorMessage(error)}`,
    };
  }
  return classifyPaidResponse(paid, sent, terms);
}

async function classifyPaidResponse(
  paid: Response,
  sent: PaymentSent,
  terms: ValidatedPaymentTerms,
): Promise<PurchaseResult> {
  const { settlement, error: settlementError } = readSettlement(paid);
  const base = { ...sent, httpStatus: paid.status, ...(settlement ? { settlement } : {}) };
  const reported =
    settlement !== undefined &&
    settlement.success &&
    settlement.network === terms.network &&
    isSignature(settlement.transaction);

  if (paid.ok) {
    const body = await readBody(paid);
    if (reported) return { ...base, status: 'settlement-reported', settlement, ...body };
    return {
      ...base,
      status: 'unknown',
      reason: settlementError ?? 'resource returned without a valid settlement response',
      ...body,
    };
  }
  await discard(paid);
  if (reported) {
    return {
      ...base,
      status: 'settlement-reported-resource-failed',
      settlement,
      reason: `server settled but answered HTTP ${paid.status}`,
    };
  }
  if (paid.status === 402 && !settlementError && !settlement?.transaction) {
    return { ...base, status: 'rejected', reason: settlement?.errorReason ?? refusalReason(paid) };
  }
  return {
    ...base,
    status: 'unknown',
    reason: settlementError ?? settlement?.errorReason ?? `HTTP ${paid.status} after sending payment`,
  };
}

function rejectReason(
  option: PaymentRequirements,
  terms: ValidatedPaymentTerms,
  payer: Address | null,
): string | null {
  if (option.scheme !== 'exact') return `unsupported scheme ${option.scheme}`;
  if (option.network !== terms.network) return `network ${option.network} is not ${terms.network}`;
  if (option.asset !== terms.asset) return `asset ${option.asset} is not ${terms.asset}`;
  if (option.payTo !== terms.expectedRecipient) {
    return `recipient ${option.payTo} is not the expected ${terms.expectedRecipient}`;
  }
  if (!withinDepth(option.extra, 3)) return 'extra is nested too deeply';
  // Payment terms the @x402/svm 2.32.0 client cannot build; refuse rather than sign something else.
  const splits = option.extra?.splits;
  if (splits !== undefined && !(Array.isArray(splits) && splits.length === 0)) {
    return 'multi-payee splits (extra.splits) are not supported by the SDK signer';
  }
  if (option.extra?.ataCreationRequired === true) {
    return 'recipient token account creation (extra.ataCreationRequired) is not supported by the SDK signer';
  }
  try {
    const amount = parseAmount(option.amount, 'amount', { positive: true });
    if (amount > terms.maxAmount) return `amount ${amount} is above the maximum ${terms.maxAmount}`;
    const feePayer = parseAddress(option.extra?.feePayer, 'extra.feePayer');
    if (payer !== null && feePayer === payer) return 'fee payer is the buyer';
    parseTimeoutSeconds(option.maxTimeoutSeconds);
  } catch (error) {
    return safeErrorMessage(error);
  }
  return null;
}

function answerExtensions(
  declared: Record<string, unknown> | undefined,
): { answers: Record<string, unknown>; paymentId?: string } | { reason: string } {
  const problem = extensionProblem(declared);
  if (problem !== null) return { reason: problem };
  const answers: Record<string, unknown> = {};
  let paymentId: string | undefined;
  for (const [name, declaration] of Object.entries(declared ?? {})) {
    if (INFORMATIONAL_EXTENSIONS.has(name)) continue;
    paymentId = generatePaymentId();
    // The helper writes the id into the declaration it is given, so give it a copy.
    Object.assign(
      answers,
      appendPaymentIdentifierToExtensions({ [name]: structuredClone(declaration) }, paymentId),
    );
  }
  return paymentId ? { answers, paymentId } : { answers };
}

function extensionProblem(declared: Record<string, unknown> | undefined): string | null {
  for (const [name, declaration] of Object.entries(declared ?? {})) {
    if (INFORMATIONAL_EXTENSIONS.has(name)) continue;
    if (name !== PAYMENT_IDENTIFIER) return `unsupported x402 extension ${JSON.stringify(name.slice(0, 64))}`;
    if (!isPaymentIdentifierExtension(declaration)) return 'the payment-identifier declaration is malformed';
  }
  return null;
}

function readChallenge(response: Response, url: URL): { required: PaymentRequired } | { reason: string } {
  const header = response.headers.get('PAYMENT-REQUIRED');
  if (!header) {
    // MPP (the Machine Payments Protocol, used by pay.sh's default gateways) challenges with
    // `WWW-Authenticate: Payment ...` instead. It is a different protocol: refuse it by name.
    const authenticate = response.headers.get('WWW-Authenticate') ?? '';
    return /^\s*Payment\b/i.test(authenticate)
      ? {
          reason: 'the server asks for MPP (WWW-Authenticate: Payment), not x402; this kit pays x402 v2 only',
        }
      : { reason: '402 without a PAYMENT-REQUIRED header (x402 v2)' };
  }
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
  // Informational extensions are never read (bazaar, for example, carries a deep JSON Schema);
  // the depth bound applies to the ones this client processes.
  const processed = Object.entries(required.extensions ?? {}).filter(
    ([name]) => !INFORMATIONAL_EXTENSIONS.has(name),
  );
  if (!processed.every(([, declaration]) => withinDepth(declaration, 5))) {
    return { reason: 'extensions are nested too deeply' };
  }
  if (!sameResource(required.resource.url, url)) {
    return { reason: 'the 402 describes a different resource than the one requested' };
  }
  return { required };
}

function sameResource(declared: string, requested: URL): boolean {
  try {
    const declaredUrl = new URL(declared);
    return (
      declaredUrl.host === requested.host &&
      declaredUrl.pathname === requested.pathname &&
      declaredUrl.search === requested.search
    );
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
    const transaction = decodeWireTransaction(decodeBase64(wire, 'payment transaction'));
    const problems = await exactPaymentProblems(transaction.message, {
      payer,
      recipient: parseAddress(selected.payTo),
      asset: parseAddress(selected.asset),
      amount: BigInt(selected.amount),
      feePayer: parseAddress(selected.extra.feePayer),
    });
    const buyerSignature = transaction.signatures[payer];
    const validSignature =
      !!buyerSignature &&
      (await verifySignature(await getPublicKeyFromAddress(payer), buyerSignature, transaction.messageBytes));
    if (!validSignature) problems.push('the buyer has not validly signed the transaction');
    return problems;
  } catch (error) {
    return [safeErrorMessage(error)];
  }
}

function readSettlement(response: Response): { settlement?: SettleResponse; error?: string } {
  const header = response.headers.get('PAYMENT-RESPONSE');
  if (header === null) return {};
  if (header.length > MAX_HEADER_BYTES) return { error: 'PAYMENT-RESPONSE header is too large' };
  let decoded: unknown;
  try {
    decoded = decodePaymentResponseHeader(header);
  } catch {
    return { error: 'PAYMENT-RESPONSE is not decodable' };
  }
  if (
    !isRecord(decoded) ||
    typeof decoded.success !== 'boolean' ||
    typeof decoded.transaction !== 'string' ||
    typeof decoded.network !== 'string' ||
    !/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,64}$/.test(decoded.network)
  ) {
    return { error: 'PAYMENT-RESPONSE is malformed' };
  }
  return {
    settlement: {
      success: decoded.success,
      transaction: decoded.transaction.slice(0, 128),
      network: decoded.network as SettleResponse['network'],
      ...(typeof decoded.payer === 'string' ? { payer: decoded.payer.slice(0, 64) } : {}),
      ...(typeof decoded.errorReason === 'string' ? { errorReason: decoded.errorReason.slice(0, 200) } : {}),
    },
  };
}

function refusalReason(response: Response): string {
  const header = response.headers.get('PAYMENT-REQUIRED') ?? '';
  if (header.length > MAX_HEADER_BYTES) return 'payment refused';
  try {
    const error: unknown = decodePaymentRequiredHeader(header).error;
    return typeof error === 'string' && error ? `payment refused: ${error.slice(0, 200)}` : 'payment refused';
  } catch {
    return 'payment refused';
  }
}

async function readBody(response: Response): Promise<{ body: string } | { bodyError: string }> {
  try {
    return { body: await readLimitedText(response, MAX_BODY_BYTES) };
  } catch (error) {
    return { bodyError: safeErrorMessage(error) };
  }
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // already consumed or closed
  }
}

function withinDepth(value: unknown, depth: number): boolean {
  if (typeof value !== 'object' || value === null) return true;
  return depth > 0 && Object.values(value).every((child) => withinDepth(child, depth - 1));
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  const keys = Object.keys(value).sort();
  return Object.fromEntries(keys.map((key) => [key, canonical(value[key])]));
}
