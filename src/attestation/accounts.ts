// Mode A attested-signer records of the Solana Confidential Compute verifier.
//
// Layout, seeds and expiry rules follow solana-foundation/confidential-compute
// (Apache-2.0) at 53e4e42dd4557013af2fb5781d652bb434f77550:
// sdks/typescript/src/index.ts (parseAttestedSignerAccount, deriveSignerPda,
// isAttestedSignerValid) and crates/solana-confidential-compute-cpi/src/lib.rs
// (expires_slot == 0 is a governance revocation; slot expiry is inclusive, Unix
// expiry exclusive). Upstream's TypeScript SDK is not published to npm, so this is a
// small version-specific decoder. Re-check it when upstream changes.
//
// Two separate results:
//   inspectSignerRecord  -> RECORD INSPECTED: what is on-chain, structurally checked.
//   verifyTrustedSigner  -> TRUSTED ACTIVE IDENTITY VERIFIED: only against a platform
//                           and measurement the caller obtained from a source it trusts.
// Neither re-verifies hardware evidence (the program did that at registration) or says
// anything about what the workload did.
import { address, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress, type Address } from '@solana/kit';
import { base64Bytes, decodeClock, hex, parseAddress, CLOCK_SYSVAR, DEFAULT_TIMEOUT_MS, type ClockSnapshot, type SolanaRpc } from '../solana/rpc.ts';

export const VERIFIER_PROGRAM_ID = address('EKfHCTnsbRQfURsdmzkmuoxUx7DVt8WsQ5X7t49ZZZh');
export const SIGNER_SEED = 'attested_signer_v2';
export const ACCOUNT_SIZE = 154;
export const DISCRIMINATOR = Uint8Array.from([43, 255, 114, 40, 233, 28, 127, 238]);

export const PLATFORMS: Record<number, string> = {
  1: 'amd-sev-snp', 2: 'aws-nitro', 3: 'gcp-confidential-space', 4: 'nvidia-gpu', 5: 'intel-tdx', 255: 'mock',
};
/**
 * Platforms this starter will treat as trusted. Upstream consumers also accept 3
 * (Confidential Space), but its 48-byte measurement encodes an image digest whose
 * layout this starter has not validated, so it is inspect-only here. Upstream rejects 4.
 */
export const TRUSTED_PLATFORMS: Record<string, number> = { 'amd-sev-snp': 1, 'aws-nitro': 2, 'intel-tdx': 5 };

export interface AttestedSigner {
  signer: Address;
  platform: number;
  measurement: string;
  chipIdHash: string;
  tcbVersion: bigint;
  registeredSlot: bigint;
  expiresSlot: bigint;
  bump: number;
  expiresUnix: bigint;
}

/** Decode the packed 154-byte V2 record. Throws on any other size or discriminator. */
export function decodeAttestedSigner(data: Uint8Array): AttestedSigner {
  if (data.length !== ACCOUNT_SIZE) throw new Error(`unsupported layout: ${data.length} bytes, expected ${ACCOUNT_SIZE}`);
  if (!DISCRIMINATOR.every((b, i) => data[i] === b)) throw new Error('unsupported layout: not an AttestedSignerAccount discriminator');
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
  return getProgramDerivedAddress({ programAddress: programId, seeds: [SIGNER_SEED, getAddressEncoder().encode(signer)] });
}

export interface Check { name: string; ok: boolean; detail: string }

export interface SignerInspection {
  signer: Address;
  programId: Address;
  recordAddress: Address;
  contextSlot: bigint;
  clock: ClockSnapshot;
  record: AttestedSigner | null;
  /** Structural checks. All must pass for the record to be usable at all. */
  checks: Check[];
  state: { revoked: boolean; expiredBySlot: boolean; expiredByUnix: boolean; active: boolean } | null;
}

export interface AccountSnapshot { owner: Address; data: Uint8Array }

/** Pure part of the inspection, so it can be tested with synthetic accounts. */
export function inspectRecord(signer: Address, programId: Address, recordAddress: Address, canonicalBump: number,
  account: AccountSnapshot | null, clock: ClockSnapshot, contextSlot: bigint): SignerInspection {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => { checks.push({ name, ok, detail }); return ok; };
  const result: SignerInspection = { signer, programId, recordAddress, contextSlot, clock, record: null, checks, state: null };
  if (!add('record exists', account !== null, account ? `at ${recordAddress}` : `no account at ${recordAddress}`) || !account) return result;
  if (!add('owner is verifier program', account.owner === programId, `owner ${account.owner}`)) return result;
  let record: AttestedSigner;
  try {
    record = decodeAttestedSigner(account.data);
    add('layout', true, `${ACCOUNT_SIZE}-byte V2 record`);
  } catch (error) {
    add('layout', false, error instanceof Error ? error.message : 'undecodable');
    return result;
  }
  result.record = record;
  add('record names this signer', record.signer === signer, `record signer ${record.signer}`);
  add('canonical PDA bump', record.bump === canonicalBump, `record bump ${record.bump}, derived ${canonicalBump}`);
  add('platform is known', PLATFORMS[record.platform] !== undefined, `platform ${record.platform} (${PLATFORMS[record.platform] ?? 'unknown'})`);
  const revoked = record.expiresSlot === 0n;
  const expiredBySlot = clock.slot > record.expiresSlot;
  const expiredByUnix = !(clock.unixTimestamp >= 0n && clock.unixTimestamp < record.expiresUnix);
  result.state = { revoked, expiredBySlot, expiredByUnix, active: !revoked && !expiredBySlot && !expiredByUnix };
  return result;
}

/** Fetch the record and the Clock sysvar in one finalized getMultipleAccounts call (one snapshot). */
export async function inspectSignerRecord(rpc: SolanaRpc, signerInput: unknown, programId: Address = VERIFIER_PROGRAM_ID): Promise<SignerInspection> {
  const signer = parseAddress(signerInput, 'signer');
  const [recordAddress, bump] = await signerRecordAddress(signer, programId);
  const { context, value } = await rpc.getMultipleAccounts([recordAddress, CLOCK_SYSVAR], { encoding: 'base64', commitment: 'finalized' })
    .send({ abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
  const [account, clockAccount] = value;
  if (!clockAccount) throw new Error('RPC returned no Clock sysvar');
  const snapshot = account ? { owner: account.owner, data: base64Bytes(account.data) } : null;
  return inspectRecord(signer, programId, recordAddress, bump, snapshot, decodeClock(base64Bytes(clockAccount.data)), context.slot);
}

export interface TrustExpectation { platform: string; measurement: string }

/** TRUSTED ACTIVE IDENTITY VERIFIED only if every failure list is empty. */
export function verifyTrustedSigner(inspection: SignerInspection, expected: TrustExpectation): { verified: boolean; failures: string[] } {
  const failures = inspection.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  const platform = TRUSTED_PLATFORMS[expected.platform];
  if (platform === undefined) failures.push(`expected platform must be one of ${Object.keys(TRUSTED_PLATFORMS).join(', ')}`);
  if (!/^[0-9a-f]{96}$/i.test(expected.measurement)) failures.push('expected measurement must be 96 hex characters');
  const { record, state } = inspection;
  if (!record || !state) return { verified: false, failures: failures.length ? failures : ['no decodable record'] };
  if (record.platform !== platform) failures.push(`platform ${record.platform} (${PLATFORMS[record.platform] ?? 'unknown'}) is not the expected ${expected.platform}`);
  if (record.measurement !== expected.measurement.toLowerCase()) failures.push('measurement does not match the expected measurement');
  if (state.revoked) failures.push('revoked (expires_slot is 0)');
  if (state.expiredBySlot) failures.push(`expired at slot ${record.expiresSlot}; cluster slot ${inspection.clock.slot}`);
  if (state.expiredByUnix) failures.push(`expired at unix ${record.expiresUnix}; cluster time ${inspection.clock.unixTimestamp}`);
  return { verified: failures.length === 0, failures };
}
