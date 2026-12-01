// Mode A signer-record decoding and trust checks, from confidential-compute 53e4e42 (Apache-2.0).
// Inspection, active status and trust are separate; none proves current key confinement.
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from '@solana/kit';
import { SYSVAR_CLOCK_ADDRESS } from '@solana/sysvars';
import {
  decodeAccountData,
  decodeClock,
  deadlineSignal,
  parseAddress,
  safeErrorMessage,
  toHex,
  type AccountSnapshot,
  type ClockSnapshot,
  type ReadOptions,
  type SolanaRpc,
} from '../solana/rpc.ts';

export const VERIFIER_PROGRAM_ID = address('EKfHCTnsbRQfURsdmzkmuoxUx7DVt8WsQ5X7t49ZZZh');
export const ACCOUNT_SIZE = 154;
const SIGNER_SEED = 'attested_signer_v2';
const DISCRIMINATOR = Uint8Array.from([43, 255, 114, 40, 233, 28, 127, 238]);

export const PLATFORMS: Readonly<Record<number, string>> = Object.freeze({
  1: 'amd-sev-snp',
  2: 'aws-nitro',
  3: 'gcp-confidential-space',
  4: 'nvidia-gpu',
  5: 'intel-tdx',
  255: 'mock',
});

// Upstream consumers trust 1, 2, 3 and 5; NVIDIA lacks authenticated evidence and mock is not hardware.
const TRUSTED_PLATFORMS: Readonly<Record<string, number>> = Object.freeze({
  'amd-sev-snp': 1,
  'aws-nitro': 2,
  'gcp-confidential-space': 3,
  'intel-tdx': 5,
});

// GCP and TDX store a 32-byte digest followed by 16 zero bytes.
const DIGEST_MEASUREMENT_PLATFORMS: ReadonlySet<number> = new Set([3, 5]);

interface AttestedSigner {
  signer: Address;
  platform: number;
  /** 48 bytes, hex. */
  measurement: string;
  chipIdHash: string;
  tcbVersion: bigint;
  /** Clock slot at registration. Upstream sets expiresSlot = registeredSlot + TTL. */
  registeredSlot: bigint;
  /** Inclusive. 0 means revoked by revoke_attested_signer. */
  expiresSlot: bigint;
  bump: number;
  /** Exclusive. */
  expiresUnix: bigint;
}

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

interface SignerSnapshot {
  signer: Address;
  verifierProgramId: Address;
  contextSlot: bigint;
  record: AccountSnapshot | null;
  clock: AccountSnapshot | null;
}

export interface SignerInspection {
  snapshot: SignerSnapshot;
  signer: Address;
  verifierProgramId: Address;
  recordAddress: Address;
  contextSlot: bigint;
  clock: ClockSnapshot;
  record: AttestedSigner | null;
  /** RECORD INSPECTED when every check passes. */
  checks: Check[];
  /** ACTIVE RECORD when `active`. Revocation here is expires_slot == 0 only; see verifyTrustedSigner. */
  state: { revoked: boolean; expiredBySlot: boolean; expiredByUnix: boolean; active: boolean } | null;
}

export interface TrustExpectation {
  /** From your own configuration, never from the workload or its evidence. */
  platform: string;
  /**
   * The full 48-byte measurement as 96 hex characters. For Confidential Space and TDX a
   * 32-byte digest (64 hex characters, optionally prefixed "sha256:") is also accepted
   * and zero-padded exactly as the verifier stores it.
   */
  measurement: string;
  /** The verifier you trust. Default: the shared devnet verifier. */
  verifierProgramId?: string | undefined;
}

/** Decode the packed 154-byte V2 record. Throws on any other size or discriminator. */
export function decodeAttestedSigner(data: Uint8Array): AttestedSigner {
  if (data.length !== ACCOUNT_SIZE) {
    throw new Error(`unsupported layout: ${data.length} bytes, expected ${ACCOUNT_SIZE}`);
  }
  if (!DISCRIMINATOR.every((byte, i) => data[i] === byte)) {
    throw new Error('unsupported layout: not an AttestedSignerAccount discriminator');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    signer: getAddressDecoder().decode(data.subarray(8, 40)),
    platform: data[40] as number,
    measurement: toHex(data.subarray(41, 89)),
    chipIdHash: toHex(data.subarray(89, 121)),
    tcbVersion: view.getBigUint64(121, true),
    registeredSlot: view.getBigUint64(129, true),
    expiresSlot: view.getBigUint64(137, true),
    bump: data[145] as number,
    expiresUnix: view.getBigInt64(146, true),
  };
}

export async function signerRecordAddress(signer: Address, verifierProgramId: Address = VERIFIER_PROGRAM_ID) {
  return getProgramDerivedAddress({
    programAddress: verifierProgramId,
    seeds: [SIGNER_SEED, getAddressEncoder().encode(signer)],
  });
}

/** Inspect a snapshot without RPC access. The record address and bump are derived here, not taken from the caller. */
export async function inspectSignerSnapshot(snapshot: SignerSnapshot): Promise<SignerInspection> {
  const { signer, verifierProgramId, contextSlot, record: account } = snapshot;
  const clock = decodeClock(snapshot.clock);
  const [recordAddress, canonicalBump] = await signerRecordAddress(signer, verifierProgramId);
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const result: SignerInspection = {
    snapshot,
    signer,
    verifierProgramId,
    recordAddress,
    contextSlot,
    clock,
    record: null,
    checks,
    state: null,
  };

  add(
    'snapshot is consistent',
    clock.slot <= contextSlot,
    `clock slot ${clock.slot}, context slot ${contextSlot}`,
  );
  add('record exists', !!account, account ? `at ${recordAddress}` : `no account at ${recordAddress}`);
  if (!account) return result;
  const owned = account.owner === verifierProgramId;
  add('owner is verifier program', owned, `owner ${account.owner}`);
  if (!owned) return result;

  let record: AttestedSigner;
  try {
    record = decodeAttestedSigner(account.data);
    add('layout', true, `${ACCOUNT_SIZE}-byte V2 record`);
  } catch (error) {
    add('layout', false, error instanceof Error ? error.message : 'undecodable');
    return result;
  }
  result.record = record;
  const revoked = record.expiresSlot === 0n;
  add('record names this signer', record.signer === signer, `record signer ${record.signer}`);
  add(
    'canonical PDA bump',
    record.bump === canonicalBump,
    `record bump ${record.bump}, derived ${canonicalBump}`,
  );
  add(
    'platform is known',
    PLATFORMS[record.platform] !== undefined,
    `platform ${record.platform} (${PLATFORMS[record.platform] ?? 'unknown'})`,
  );
  add(
    'registration slot is consistent',
    record.registeredSlot <= clock.slot && (revoked || record.registeredSlot <= record.expiresSlot),
    `registered ${record.registeredSlot}, expires ${record.expiresSlot}, clock ${clock.slot}`,
  );

  // Upstream: Unix expiry is exclusive and a negative clock is invalid; slot expiry is inclusive.
  const expiredBySlot = clock.slot > record.expiresSlot;
  const expiredByUnix = !(clock.unixTimestamp >= 0n && clock.unixTimestamp < record.expiresUnix);
  result.state = {
    revoked,
    expiredBySlot,
    expiredByUnix,
    active: !revoked && !expiredBySlot && !expiredByUnix,
  };
  return result;
}

/** Read the record and the Clock sysvar in one getMultipleAccounts call (finalized by default) and inspect them. */
export async function inspectSignerRecord(
  rpc: SolanaRpc,
  signerInput: unknown,
  options: ReadOptions & { verifierProgramId?: Address } = {},
): Promise<SignerInspection> {
  const signer = parseAddress(signerInput, 'signer');
  const verifierProgramId = options.verifierProgramId ?? VERIFIER_PROGRAM_ID;
  const [recordAddress] = await signerRecordAddress(signer, verifierProgramId);
  const { context, value } = await rpc
    .getMultipleAccounts([recordAddress, SYSVAR_CLOCK_ADDRESS], {
      encoding: 'base64',
      commitment: options.commitment ?? 'finalized',
    })
    .send({ abortSignal: deadlineSignal(options) });
  const [record, clock] = value;
  return inspectSignerSnapshot({
    signer,
    verifierProgramId,
    contextSlot: context.slot,
    record: snapshotOf(record, 'record data'),
    clock: snapshotOf(clock, 'Clock data'),
  });
}

/** The verifier the caller trusts: their configured program, or the shared devnet verifier. */
export function trustedVerifierProgramId(expected: TrustExpectation): Address {
  return expected.verifierProgramId === undefined
    ? VERIFIER_PROGRAM_ID
    : parseAddress(expected.verifierProgramId, 'expected verifierProgramId');
}

/**
 * Recomputes trust from the snapshot, ignoring derived fields. External backend-policy,
 * VCEK and JWKS revocation state is not covered; existing records remain valid until expiry.
 */
export async function verifyTrustedSigner(
  inspection: Pick<SignerInspection, 'snapshot'>,
  expected: TrustExpectation,
): Promise<{ verified: boolean; failures: string[] }> {
  const fresh = await inspectSignerSnapshot(inspection.snapshot);
  const failures = fresh.checks.filter((check) => !check.ok).map((check) => `${check.name}: ${check.detail}`);

  try {
    const trusted = trustedVerifierProgramId(expected);
    if (fresh.verifierProgramId !== trusted) {
      failures.push(`record is from program ${fresh.verifierProgramId}, not the trusted verifier ${trusted}`);
    }
  } catch (error) {
    failures.push(safeErrorMessage(error));
  }

  const platform = Object.hasOwn(TRUSTED_PLATFORMS, expected.platform)
    ? TRUSTED_PLATFORMS[expected.platform]
    : undefined;
  if (platform === undefined) {
    failures.push(`expected platform must be one of ${Object.keys(TRUSTED_PLATFORMS).join(', ')}`);
  }
  const measurement = platform === undefined ? null : expectedMeasurement(platform, expected.measurement);
  if (platform !== undefined && measurement === null) {
    failures.push(
      DIGEST_MEASUREMENT_PLATFORMS.has(platform)
        ? 'expected measurement must be 96 hex characters, or a 64-hex-character digest'
        : 'expected measurement must be 96 hex characters',
    );
  }

  const { record, state } = fresh;
  // A missing or undecodable record has already failed one of the checks above.
  if (!record || !state) return { verified: false, failures };
  if (platform !== undefined && record.platform !== platform) {
    const name = PLATFORMS[record.platform] ?? 'unknown';
    failures.push(`platform ${record.platform} (${name}) is not the expected ${expected.platform}`);
  }
  if (measurement !== null && record.measurement !== measurement) {
    failures.push('measurement does not match the expected measurement');
  }
  if (state.revoked) failures.push('revoked (expires_slot is 0)');
  if (state.expiredBySlot) {
    failures.push(`expired at slot ${record.expiresSlot}; cluster slot ${fresh.clock.slot}`);
  }
  if (state.expiredByUnix) {
    failures.push(`expired at unix ${record.expiresUnix}; cluster time ${fresh.clock.unixTimestamp}`);
  }
  return { verified: failures.length === 0, failures };
}

function snapshotOf(
  account: { owner: Address; data: unknown } | null | undefined,
  label: string,
): AccountSnapshot | null {
  return account ? { owner: account.owner, data: decodeAccountData(account.data, label) } : null;
}

function expectedMeasurement(platform: number, input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const value = input.toLowerCase();
  if (/^[0-9a-f]{96}$/.test(value)) return value;
  const digest = value.replace(/^sha256:/, '');
  if (DIGEST_MEASUREMENT_PLATFORMS.has(platform) && /^[0-9a-f]{64}$/.test(digest))
    return digest + '00'.repeat(16);
  return null;
}
