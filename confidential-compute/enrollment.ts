// Operator-only sidecar routes: POST /v1/attest (enrol the current key) and POST /v1/renew (enrol
// a new key, then replace and zeroize the old one). Both submit verifier transactions that cost
// fees. Contracts follow solana-foundation/confidential-compute (Apache-2.0) at
// 53e4e42dd4557013af2fb5781d652bb434f77550: bins/solana-confidential-compute-sidecar/src/control.rs
// (bearer token, 401/403/429 + Retry-After, shared cooldown of at least 60 s) and server.rs
// (attest_handler, renew_handler).
//
// Keep this module, its token file and its results out of application and model code: a
// process that holds the token can rotate the workload key. The token is read from a file once
// and kept in a closure; it is never returned, logged or put in an error. Nothing here retries:
// a failure or a lost response may follow a landed transaction, so check the signer record on
// chain before trying again.
import { readFileSync, statSync } from 'node:fs';
import type { Address } from '@solana/kit';
import { isRecord, parseAddress, safeErrorMessage, type CallOptions } from '../solana/rpc.ts';
import {
  createSidecarClient,
  errorReason,
  sidecarRequest,
  type SidecarClient,
  type SidecarRoute,
} from './sidecar.ts';

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_ENROLLMENT_RESPONSE_BYTES = 4_096;

export type EnrollmentOutcome =
  /** POST /v1/attest succeeded. `simulated` means dry run: nothing was registered and signing stays disabled. */
  | {
      status: 'enrolled';
      simulated: boolean;
      publicKey: Address;
      expiresSlot: bigint;
      nonceSlot: bigint | null;
      expiresUnixTimestamp: bigint | null;
    }
  /** POST /v1/renew succeeded: the sidecar now signs with `newKey`. */
  | { status: 'rotated'; simulated: boolean; previousKey: Address; newKey: Address; expiresSlot: bigint }
  /** 401: the token was refused. 403: HTTP enrollment is disabled on this sidecar. */
  | { status: 'refused'; httpStatus: 401 | 403; reason: string }
  /** 429: busy or cooling down. The cooldown is not a reason to retry automatically. */
  | { status: 'rate-limited'; retryAfterSeconds: number | null }
  /** The sidecar reported a failure. Fees may have been spent and a transaction may have landed. */
  | { status: 'failed'; httpStatus: number; reason: string }
  /** No usable response. The enrolment may or may not have happened: check on chain. */
  | { status: 'unknown'; reason: string };

export interface SidecarOperator {
  attest(options?: CallOptions): Promise<EnrollmentOutcome>;
  renew(options?: CallOptions): Promise<EnrollmentOutcome>;
}

export interface SidecarOperatorConfig {
  /** A file readable only by the operator, holding 32 to 128 URL-safe characters. */
  tokenFile: string;
  url?: string;
  fetch?: typeof fetch;
}

/** Load the operator token from its file and return the two operator calls. Sends nothing yet. */
export function createSidecarOperator(config: SidecarOperatorConfig): SidecarOperator {
  const authorization = `Bearer ${readToken(config.tokenFile)}`;
  const client = createSidecarClient({
    ...(config.url === undefined ? {} : { url: config.url }),
    ...(config.fetch === undefined ? {} : { fetch: config.fetch }),
  });
  const call = (route: SidecarRoute, options: CallOptions = {}) =>
    enroll(client, route, authorization, options);
  return Object.freeze({
    attest: (options?: CallOptions) => call('/v1/attest', options),
    renew: (options?: CallOptions) => call('/v1/renew', options),
  });
}

async function enroll(
  client: SidecarClient,
  route: SidecarRoute,
  authorization: string,
  options: CallOptions,
): Promise<EnrollmentOutcome> {
  let response: Awaited<ReturnType<typeof sidecarRequest>>;
  try {
    response = await sidecarRequest(
      client,
      'POST',
      route,
      { authorization, maxResponseBytes: MAX_ENROLLMENT_RESPONSE_BYTES },
      options,
    );
  } catch (error) {
    return { status: 'unknown', reason: `no usable response: ${safeErrorMessage(error)}` };
  }
  const { status, headers, body } = response;
  if (status === 401 || status === 403)
    return { status: 'refused', httpStatus: status, reason: errorReason(body) };
  if (status === 429) return { status: 'rate-limited', retryAfterSeconds: retryAfter(headers) };
  if (status !== 200) return { status: 'failed', httpStatus: status, reason: errorReason(body) };
  try {
    return route === '/v1/renew' ? parseRenewal(body) : parseAttestation(body);
  } catch (error) {
    return { status: 'unknown', reason: `HTTP 200 with an unreadable body: ${safeErrorMessage(error)}` };
  }
}

function parseAttestation(body: unknown): EnrollmentOutcome {
  if (!isRecord(body) || body.success !== true || typeof body.simulated !== 'boolean') {
    throw new TypeError('not an attest response');
  }
  return {
    status: 'enrolled',
    simulated: body.simulated,
    publicKey: parseAddress(body.public_key, 'public_key'),
    expiresSlot: integer(body.expires_slot, 'expires_slot'),
    nonceSlot: body.nonce_slot === null ? null : integer(body.nonce_slot, 'nonce_slot'),
    expiresUnixTimestamp:
      body.expires_unix_timestamp === null || body.expires_unix_timestamp === undefined
        ? null
        : integer(body.expires_unix_timestamp, 'expires_unix_timestamp'),
  };
}

function parseRenewal(body: unknown): EnrollmentOutcome {
  if (!isRecord(body) || body.success !== true || typeof body.simulated !== 'boolean') {
    throw new TypeError('not a renew response');
  }
  return {
    status: 'rotated',
    simulated: body.simulated,
    previousKey: parseAddress(body.previous_key, 'previous_key'),
    newKey: parseAddress(body.new_key, 'new_key'),
    expiresSlot: integer(body.expires_slot, 'expires_slot'),
  };
}

function readToken(path: string): string {
  let text: string;
  try {
    if (statSync(path).size > 256) throw new Error('too large');
    text = readFileSync(path, 'utf8');
  } catch {
    throw new Error('operator token file is missing, unreadable or too large'); // never echo contents
  }
  const token = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!TOKEN.test(token)) throw new Error('operator token file must hold 32 to 128 URL-safe characters');
  return token;
}

function retryAfter(headers: Headers): number | null {
  const header = headers.get('retry-after');
  const value = header === null ? NaN : Number(header);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function integer(value: unknown, field: string): bigint {
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new TypeError(`${field} is not an integer`);
  return BigInt(value);
}
