// Loopback client for the official confidential-compute sidecar at revision 53e4e42.
// Status is only a claim; trust also requires a matching backend and on-chain signer record.
import type { Address } from '@solana/kit';
import {
  deadlineSignal,
  isRecord,
  parseAddress,
  readLimitedText,
  safeErrorMessage,
  type CallOptions,
  type ReadOptions,
  type SolanaRpc,
} from '../solana/rpc.ts';
import {
  inspectSignerRecord,
  verifyTrustedSigner,
  VERIFIER_PROGRAM_ID,
  type SignerInspection,
  type TrustExpectation,
} from './accounts.ts';

export const DEFAULT_SIDECAR_URL = 'http://127.0.0.1:8080';
/** Request body limit of every sidecar route (server.rs MAX_SIGN_BODY). */
const MAX_SIDECAR_REQUEST_BYTES = 65_536;
const MAX_STATUS_RESPONSE_BYTES = 8_192;

export type EnclaveMode =
  'amd_sev_snp' | 'aws_nitro' | 'gcp_confidential_space' | 'nvidia_gpu' | 'intel_tdx' | 'mock';

// Sidecar session states from server.rs; simulated mode cannot sign.
export type SidecarAttestationStatus = 'unattested' | 'simulated' | 'active' | 'expired' | 'unknown';

export type SidecarRoute = '/v1/status' | '/v1/sign' | '/v1/attest' | '/v1/renew';

/** The record platform each enclave mode registers (accounts.ts PLATFORMS). */
const ENCLAVE_PLATFORMS: Readonly<Record<EnclaveMode, string>> = Object.freeze({
  amd_sev_snp: 'amd-sev-snp',
  aws_nitro: 'aws-nitro',
  gcp_confidential_space: 'gcp-confidential-space',
  nvidia_gpu: 'nvidia-gpu',
  intel_tdx: 'intel-tdx',
  mock: 'mock',
});
// Only AMD and Nitro Mode B evidence binds the workload key for consumer signing.
const CONSUMER_SIGNING_MODES: ReadonlySet<EnclaveMode> = new Set(['amd_sev_snp', 'aws_nitro']);
const ATTESTATION_STATUSES: ReadonlySet<string> = new Set([
  'unattested',
  'simulated',
  'active',
  'expired',
  'unknown',
]);

export interface SidecarClient {
  readonly url: URL;
  readonly fetch: typeof fetch;
}

export interface SidecarStatus {
  enclaveMode: EnclaveMode;
  publicKey: Address;
  attestationStatus: SidecarAttestationStatus;
  currentSlot: bigint | null;
  currentUnixTimestamp: bigint | null;
  registeredSlot: bigint | null;
  /** Inclusive. */
  expiresSlot: bigint | null;
  /** Exclusive. */
  expiresUnixTimestamp: bigint | null;
  remainingSlots: bigint | null;
  remainingSeconds: bigint | null;
}

export interface SidecarIdentity {
  status: SidecarStatus;
  sidecarReportsActive: boolean;
  backendMatches: boolean;
  /** AMD SEV-SNP and AWS Nitro only; other backends cannot authorise consumer instructions. */
  consumerSigningSupported: boolean;
  inspection: SignerInspection;
  trust: { verified: boolean; failures: string[] };
  /** True only if the sidecar reports active, its backend matches and the record is trusted. */
  verified: boolean;
  failures: string[];
}

export class SidecarHttpError extends Error {
  override name = 'SidecarHttpError';
  readonly status: number;
  readonly reason: string;
  constructor(status: number, reason: string) {
    super(`sidecar answered HTTP ${status}: ${reason}`);
    this.status = status;
    this.reason = reason;
  }
}

/** http://127.0.0.1:<port> or http://[::1]:<port>, the only addresses the sidecar binds. */
export function createSidecarClient(config: { url?: string; fetch?: typeof fetch } = {}): SidecarClient {
  return Object.freeze({
    url: parseSidecarUrl(config.url ?? DEFAULT_SIDECAR_URL),
    fetch: config.fetch ?? fetch,
  });
}

export async function getSidecarStatus(
  client: SidecarClient,
  options: CallOptions = {},
): Promise<SidecarStatus> {
  const response = await sidecarRequest(
    client,
    'GET',
    '/v1/status',
    { maxResponseBytes: MAX_STATUS_RESPONSE_BYTES },
    options,
  );
  if (response.status !== 200) throw new SidecarHttpError(response.status, errorReason(response.body));
  return parseSidecarStatus(response.body);
}

export function parseSidecarStatus(body: unknown): SidecarStatus {
  if (!isRecord(body)) throw new TypeError('sidecar status is not a JSON object');
  const { enclave_mode: enclaveMode, attestation_status: attestationStatus } = body;
  if (!isEnclaveMode(enclaveMode)) throw new TypeError('sidecar status has an unknown enclave_mode');
  if (!isAttestationStatus(attestationStatus)) {
    throw new TypeError('sidecar status has an unknown attestation_status');
  }
  const status: SidecarStatus = {
    enclaveMode,
    publicKey: parseAddress(body.public_key, 'sidecar public_key'),
    attestationStatus,
    currentSlot: optionalInteger(body.current_slot, 'current_slot', false),
    currentUnixTimestamp: optionalInteger(body.current_unix_timestamp, 'current_unix_timestamp', true),
    registeredSlot: optionalInteger(body.registered_slot, 'registered_slot', false),
    expiresSlot: optionalInteger(body.expires_slot, 'expires_slot', false),
    expiresUnixTimestamp: optionalInteger(body.expires_unix_timestamp, 'expires_unix_timestamp', true),
    remainingSlots: optionalInteger(body.remaining_slots, 'remaining_slots', false),
    remainingSeconds: optionalInteger(body.remaining_seconds, 'remaining_seconds', false),
  };
  if (status.attestationStatus === 'active' && !activeDeadlinesHold(status)) {
    throw new TypeError('sidecar status claims active but its slot and time deadlines do not hold');
  }
  return status;
}

/** Cross-check sidecar status against a finalized signer record and local expectations. */
export async function verifySidecarIdentity(
  rpc: SolanaRpc,
  status: SidecarStatus,
  expected: TrustExpectation,
  options: ReadOptions = {},
): Promise<SidecarIdentity> {
  const verifierProgramId =
    expected.verifierProgramId === undefined
      ? VERIFIER_PROGRAM_ID
      : parseAddress(expected.verifierProgramId, 'expected verifierProgramId');
  const inspection = await inspectSignerRecord(rpc, status.publicKey, { ...options, verifierProgramId });
  const trust = await verifyTrustedSigner(inspection, expected);
  const sidecarReportsActive = status.attestationStatus === 'active';
  const backendMatches = ENCLAVE_PLATFORMS[status.enclaveMode] === expected.platform;
  const failures = [
    ...(sidecarReportsActive ? [] : [`sidecar reports ${status.attestationStatus}, not active`]),
    ...(backendMatches
      ? []
      : [`sidecar backend ${status.enclaveMode} is not the expected platform ${expected.platform}`]),
    ...trust.failures,
  ];
  return {
    status,
    sidecarReportsActive,
    backendMatches,
    consumerSigningSupported: CONSUMER_SIGNING_MODES.has(status.enclaveMode),
    inspection,
    trust,
    verified: failures.length === 0,
    failures,
  };
}

/** Bounded JSON request with no redirects or ambient credentials. */
export async function sidecarRequest(
  client: SidecarClient,
  method: 'GET' | 'POST',
  route: SidecarRoute,
  request: { body?: unknown; authorization?: string; maxResponseBytes: number },
  options: CallOptions,
): Promise<{ status: number; headers: Headers; body: unknown }> {
  const payload = request.body === undefined ? undefined : JSON.stringify(request.body);
  if (payload !== undefined && Buffer.byteLength(payload) > MAX_SIDECAR_REQUEST_BYTES) {
    throw new RangeError(`sidecar request is larger than ${MAX_SIDECAR_REQUEST_BYTES} bytes`);
  }
  const headers: Record<string, string> = { accept: 'application/json' };
  if (payload !== undefined) headers['content-type'] = 'application/json';
  if (request.authorization !== undefined) headers.authorization = request.authorization;
  let response: Response;
  try {
    response = await client.fetch(new URL(route, client.url), {
      method,
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      redirect: 'error',
      credentials: 'omit',
      signal: deadlineSignal(options),
    });
  } catch (error) {
    // fetch reports "fetch failed" and keeps the reason (ECONNREFUSED, a redirect) in `cause`.
    if (error instanceof TypeError && error.cause instanceof Error) {
      throw new Error(`sidecar request failed: ${error.cause.message}`, { cause: error });
    }
    throw error;
  }
  const text = await readLimitedText(response, request.maxResponseBytes);
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON (for example a framework rejection): keep the text for errorReason.
  }
  return { status: response.status, headers: response.headers, body };
}

export function errorReason(body: unknown): string {
  if (isRecord(body) && typeof body.error === 'string') return safeErrorMessage(body.error, 200);
  if (typeof body === 'string' && body.trim()) return safeErrorMessage(body.trim(), 200);
  return 'no reason given';
}

function parseSidecarUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError('sidecar URL is not a valid URL');
  }
  if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')) {
    throw new TypeError('sidecar URL must use http on 127.0.0.1 or [::1]: the sidecar binds loopback only');
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new TypeError('sidecar URL must be a bare origin, without credentials, path or query');
  }
  return url;
}

function isEnclaveMode(value: unknown): value is EnclaveMode {
  return typeof value === 'string' && Object.hasOwn(ENCLAVE_PLATFORMS, value);
}

function isAttestationStatus(value: unknown): value is SidecarAttestationStatus {
  return typeof value === 'string' && ATTESTATION_STATUSES.has(value);
}

function activeDeadlinesHold(status: SidecarStatus): boolean {
  const { currentSlot, currentUnixTimestamp, expiresSlot, expiresUnixTimestamp } = status;
  return (
    currentSlot !== null &&
    expiresSlot !== null &&
    currentUnixTimestamp !== null &&
    expiresUnixTimestamp !== null &&
    currentUnixTimestamp >= 0n &&
    currentSlot <= expiresSlot &&
    currentUnixTimestamp < expiresUnixTimestamp
  );
}

function optionalInteger(value: unknown, field: string, signed: boolean): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || (!signed && value < 0)) {
    throw new TypeError(`sidecar status ${field} is not a valid integer`);
  }
  return BigInt(value);
}
