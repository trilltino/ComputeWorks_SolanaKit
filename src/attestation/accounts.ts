// Mode A attested-signer records of the Solana Confidential Compute verifier.
// Layout, seeds and validity rules follow solana-foundation/confidential-compute
// (Apache-2.0) at 53e4e42dd4557013af2fb5781d652bb434f77550: sdks/typescript/src/index.ts
// and crates/solana-confidential-compute-cpi/src/lib.rs (assert_attestation_signer).
// Upstream's TypeScript SDK is not on npm, so this is a small version-specific decoder.
//
// Three separate results:
//   RECORD INSPECTED                  the record exists and is structurally sound
//   ACTIVE RECORD                     ...and is neither revoked nor expired
//   TRUSTED ACTIVE IDENTITY VERIFIED  ...and matches a platform, measurement and verifier
//                                     program the caller configured independently
// None re-verifies hardware evidence (the program did that at registration), proves the
// key is still held inside the enclave, or shows that the key performed any action.
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from '@solana/kit';
import {
  accountData,
  deadline,
  hex,
  parseAddress,
  readClock,
  CLOCK_SYSVAR,
  type AccountSnapshot,
  type ClockSnapshot,
  type ReadOptions,
  type SolanaRpc,
} from '../solana/rpc.ts';

export const VERIFIER_PROGRAM_ID = address('EKfHCTnsbRQfURsdmzkmuoxUx7DVt8WsQ5X7t49ZZZh');
const SIGNER_SEED = 'attested_signer_v2';
export const ACCOUNT_SIZE = 154;
const DISCRIMINATOR = Uint8Array.from([43, 255, 114, 40, 233, 28, 127, 238]);

export const PLATFORMS: Readonly<Record<number, string>> = Object.freeze({
  1: 'amd-sev-snp',
  2: 'aws-nitro',
  3: 'gcp-confidential-space',
  4: 'nvidia-gpu',
  5: 'intel-tdx',
  255: 'mock',
});
/**
 * Platforms this kit will treat as trusted. Upstream consumers also accept 3 (GCP
 * Confidential Space), but its 48-byte measurement encodes an image digest whose layout
 * this kit has not validated, so it is inspect-only. Upstream consumers reject 4 (NVIDIA).
 */
export const TRUSTED_PLATFORMS: Readonly<Record<string, number>> = Object.freeze({
  'amd-sev-snp': 1,
  'aws-nitro': 2,
  'intel-tdx': 5,
});

export interface AttestedSigner {
  signer: Address;
  platform: number;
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

/** Decode the packed 154-byte V2 record. Throws on any other size or discriminator. */
export function decodeAttestedSigner(data: Uint8Array): AttestedSigner {
  if (data.length !== ACCOUNT_SIZE) {
    throw new Error(`unsupported layout: ${data.length} bytes, expected ${ACCOUNT_SIZE}`);
  }
  if (!DISCRIMINATOR.every((b, i) => data[i] === b)) {
    throw new Error('unsupported layout: not an AttestedSignerAccount discriminator');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    signer: getAddressDecoder().decode(data.subarray(8, 40)),
    platform: data[40] as number,
    measurement: hex(data.subarray(41, 89)),
    chipIdHash: hex(data.subarray(89, 121)),
    tcbVersion: view.getBigUint64(121, true),
    registeredSlot: view.getBigUint64(129, true),
    expiresSlot: view.getBigUint64(137, true),
    bump: data[145] as number,
    expiresUnix: view.getBigInt64(146, true),
  };
}

export async function signerRecordAddress(signer: Address, programId: Address = VERIFIER_PROGRAM_ID) {
  return getProgramDerivedAddress({
    programAddress: programId,
    seeds: [SIGNER_SEED, getAddressEncoder().encode(signer)],
  });
}

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

/** Raw accounts from one getMultipleAccounts call: the only input any result is computed from. */
export interface SignerSnapshot {
  signer: Address;
  programId: Address;
  contextSlot: bigint;
  /** The account at the derived record address, or null if there is none. */
  record: AccountSnapshot | null;
  clock: AccountSnapshot | null;
}

export interface SignerInspection {
  snapshot: SignerSnapshot;
  signer: Address;
  programId: Address;
  recordAddress: Address;
  contextSlot: bigint;
  clock: ClockSnapshot;
  record: AttestedSigner | null;
  /** RECORD INSPECTED when every check passes. */
  checks: Check[];
  /** ACTIVE RECORD when `active`. Revocation here is expires_slot == 0 only; see verifyTrustedSigner. */
  state: { revoked: boolean; expiredBySlot: boolean; expiredByUnix: boolean; active: boolean } | null;
}

/** Inspect a snapshot without RPC access. The record address and bump are derived here, not taken from the caller. */
export async function inspectSignerSnapshot(snapshot: SignerSnapshot): Promise<SignerInspection> {
  const { signer, programId, contextSlot, record: account } = snapshot;
  const clock = readClock(snapshot.clock);
  const [recordAddress, canonicalBump] = await signerRecordAddress(signer, programId);
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const result: SignerInspection = {
    snapshot,
    signer,
    programId,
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
  if (!account) {
    add('record exists', false, `no account at ${recordAddress}`);
    return result;
  }
  add('record exists', true, `at ${recordAddress}`);
  if (account.owner !== programId) {
    add('owner is verifier program', false, `owner ${account.owner}`);
    return result;
  }
  add('owner is verifier program', true, `owner ${account.owner}`);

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
  opts: ReadOptions & { programId?: Address } = {},
): Promise<SignerInspection> {
  const signer = parseAddress(signerInput, 'signer');
  const programId = opts.programId ?? VERIFIER_PROGRAM_ID;
  const [recordAddress] = await signerRecordAddress(signer, programId);
  const { context, value } = await rpc
    .getMultipleAccounts([recordAddress, CLOCK_SYSVAR], {
      encoding: 'base64',
      commitment: opts.commitment ?? 'finalized',
    })
    .send({ abortSignal: deadline(opts) });
  const [record, clock] = value;
  return inspectSignerSnapshot({
    signer,
    programId,
    contextSlot: context.slot,
    record: record ? { owner: record.owner, data: accountData(record.data, 'record data') } : null,
    clock: clock ? { owner: clock.owner, data: accountData(clock.data, 'Clock data') } : null,
  });
}

export interface TrustExpectation {
  /** From your own configuration, never from the workload or its evidence. */
  platform: string;
  /** 96 hex characters. */
  measurement: string;
  /** The verifier you trust. Default: the shared devnet verifier. */
  programId?: string;
}

/**
 * TRUSTED ACTIVE IDENTITY VERIFIED only if `failures` is empty. The result is recomputed
 * from `inspection.snapshot`; the other, derived fields of `inspection` are ignored.
 *
 * Not covered: governance state outside the record. Clearing a backend policy or
 * revoking a VCEK or JWKS key stops new registrations but leaves existing records
 * valid until expiry; upstream consumers do not check it either.
 */
export async function verifyTrustedSigner(
  inspection: Pick<SignerInspection, 'snapshot'>,
  expected: TrustExpectation,
): Promise<{ verified: boolean; failures: string[] }> {
  const fresh = await inspectSignerSnapshot(inspection.snapshot);
  const failures = fresh.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  let trustedProgram: Address | null = null;
  try {
    trustedProgram =
      expected.programId === undefined
        ? VERIFIER_PROGRAM_ID
        : parseAddress(expected.programId, 'expected programId');
  } catch (error) {
    failures.push(error instanceof Error ? error.message : 'invalid expected programId');
  }
  if (trustedProgram && fresh.programId !== trustedProgram) {
    failures.push(`record is from program ${fresh.programId}, not the trusted verifier ${trustedProgram}`);
  }
  const platform = Object.hasOwn(TRUSTED_PLATFORMS, expected.platform)
    ? TRUSTED_PLATFORMS[expected.platform]
    : undefined;
  if (platform === undefined) {
    failures.push(`expected platform must be one of ${Object.keys(TRUSTED_PLATFORMS).join(', ')}`);
  }
  if (typeof expected.measurement !== 'string' || !/^[0-9a-f]{96}$/i.test(expected.measurement)) {
    failures.push('expected measurement must be 96 hex characters');
  }
  const { record, state } = fresh;
  if (!record || !state) {
    return { verified: false, failures: failures.length ? failures : ['no decodable record'] };
  }
  if (platform !== undefined && record.platform !== platform) {
    failures.push(
      `platform ${record.platform} (${PLATFORMS[record.platform] ?? 'unknown'}) is not the expected ${expected.platform}`,
    );
  }
  if (typeof expected.measurement === 'string' && record.measurement !== expected.measurement.toLowerCase()) {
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
