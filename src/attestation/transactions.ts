// Public transaction inspection for Solana Confidential Compute.
//
// Ported from solana-foundation/confidential-compute (Apache-2.0) at
// 53e4e42dd4557013af2fb5781d652bb434f77550, sdks/typescript/src/index.ts
// (hashAction, hashCompiledAction, computeCommitment) and the Mode B field offsets in
// bins/solana-confidential-compute-sidecar/src/server.rs (mode_b_action_hash).
// Changes: rewritten for Solana Kit compiled messages; legacy V1/V2 digests omitted.
// The digest format is upstream's "V3 effective-privilege" commitment (domain string
// "solana-confidential-compute:action:v1\0"); V1 and V2 digests are not accepted upstream.
//
// What this establishes, and what it does not:
// - a successful transaction whose verifier instruction committed to the action hash of
//   the instruction that follows it. The hardware evidence inside the instruction is not
//   re-verified here; the on-chain program checked it when the transaction executed.
// - it does not show that any off-chain tool call was authorised or that nothing else ran.
import { createHash } from 'node:crypto';
import {
  address, getAddressDecoder, getAddressEncoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, isSignature,
  type Address, type CompiledTransactionMessage,
} from '@solana/kit';
import { base64Bytes, hex, DEFAULT_TIMEOUT_MS, type SolanaRpc } from '../solana/rpc.ts';
import { VERIFIER_PROGRAM_ID } from './accounts.ts';

export const ACTION_COMMITMENT_DOMAIN = new TextEncoder().encode('solana-confidential-compute:action:v1\0');

const INSTRUCTIONS: Record<string, string> = {
  f6f9640e66745c91: 'verify_and_register (AMD SEV-SNP, Mode A)',
  d1040aef038edffa: 'verify_atomic_with_nonce (AMD SEV-SNP, Mode B)',
  '4113c39543db194b': 'verify_atomic (legacy, fails closed upstream)',
  '6b4cb2a9d792175f': 'verify_nitro_attestation (AWS Nitro)',
  '68260cc783f04ea5': 'verify_google_jwt (GCP Confidential Space)',
  '1f022868459bea78': 'verify_nvidia_attestation (NVIDIA, rejected by upstream consumers)',
  '5a350059a4466bba': 'init_policy_registry', '159bf59a648a2aa6': 'set_backend_policy', fdc5d3d1cd56162b: 'set_gcp_tenant_policy',
  e39672d98eac64e4: 'update_policy', '89d46047de058568': 'rotate_root_cert', '7ac3e874cb89db0e': 'register_jwks_key',
  b8660c2d63802910: 'revoke_jwks_key', f8e197231c0f550c: 'rotate_authority', ae09428a02bf513d: 'revoke_attested_signer',
  '5122f33b40451d59': 'revoke_vcek',
};

// Solana 2.3.1 ReservedAccountKeys, copied from upstream: requested writes to these are rejected.
const RESERVED = new Set([
  'AddressLookupTab1e1111111111111111111111111', 'BPFLoader2111111111111111111111111111111111', 'BPFLoader1111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111', 'ComputeBudget111111111111111111111111111111', 'Config1111111111111111111111111111111111111',
  'Ed25519SigVerify111111111111111111111111111', 'Feature111111111111111111111111111111111111', 'LoaderV411111111111111111111111111111111111',
  'NativeLoader1111111111111111111111111111111', 'KeccakSecp256k11111111111111111111111111111', 'Secp256r1SigVerify1111111111111111111111111',
  'StakeConfig11111111111111111111111111111111', 'Stake11111111111111111111111111111111111111', '11111111111111111111111111111111',
  'Vote111111111111111111111111111111111111111', 'Sysvar1111111111111111111111111111111111111', 'SysvarC1ock11111111111111111111111111111111',
  'SysvarEpochRewards1111111111111111111111111', 'SysvarEpochSchedu1e111111111111111111111111', 'SysvarFees111111111111111111111111111111111',
  'Sysvar1nstructions1111111111111111111111111', 'SysvarLastRestartS1ot1111111111111111111111', 'SysvarRecentB1ockHashes11111111111111111111',
  'SysvarRent111111111111111111111111111111111', 'SysvarRewards111111111111111111111111111111', 'SysvarS1otHashes111111111111111111111111111',
  'SysvarS1otHistory11111111111111111111111111', 'SysvarStakeHistory1111111111111111111111111', 'ZkTokenProof1111111111111111111111111111111',
  'ZkE1Gama1Proof11111111111111111111111111111',
]);

const sha256 = (...parts: Uint8Array[]): Uint8Array => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};
const u32 = (n: number): Uint8Array => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };

export interface ActionAccount { address: Address; isSigner: boolean; isWritable: boolean }

/** V3 action digest over effective account metas, the discriminator and the data. */
export function hashAction(discriminator: Uint8Array, accounts: readonly ActionAccount[], data: Uint8Array): Uint8Array {
  const enc = getAddressEncoder();
  const metas = accounts.flatMap((a) => [new Uint8Array(enc.encode(a.address)), Uint8Array.of(Number(a.isSigner), Number(a.isWritable))]);
  return sha256(ACTION_COMMITMENT_DOMAIN, u32(accounts.length), ...metas, u32(discriminator.length + data.length), discriminator, data);
}

/** SHA-256(slotHash || actionHash || consumerProgramId): what the hardware report binds in Mode B. */
export function computeCommitment(slotHash: Uint8Array, actionHash: Uint8Array, consumerProgram: Address): Uint8Array {
  return sha256(slotHash, actionHash, new Uint8Array(getAddressEncoder().encode(consumerProgram)));
}

export interface Message {
  version: 'legacy' | 0 | 1;
  header: { numSignerAccounts: number; numReadonlySignerAccounts: number; numReadonlyNonSignerAccounts: number };
  staticAccounts: readonly Address[];
  usesLookupTables: boolean;
  instructions: { programIndex: number; accountIndices: number[]; data: Uint8Array }[];
}

export function normaliseMessage(m: CompiledTransactionMessage): Message {
  if (m.version === 1) {
    return {
      version: 1, header: m.header, staticAccounts: m.staticAccounts, usesLookupTables: false,
      instructions: m.instructionHeaders.map((h, i) => ({
        programIndex: h.programAccountIndex,
        accountIndices: [...(m.instructionPayloads[i]?.instructionAccountIndices ?? [])],
        data: Uint8Array.from(m.instructionPayloads[i]?.instructionData ?? []),
      })),
    };
  }
  return {
    version: m.version, header: m.header, staticAccounts: m.staticAccounts,
    usesLookupTables: m.version === 0 && (m.addressTableLookups?.length ?? 0) > 0,
    instructions: m.instructions.map((ix) => ({ programIndex: ix.programAddressIndex, accountIndices: [...(ix.accountIndices ?? [])], data: Uint8Array.from(ix.data ?? []) })),
  };
}

export function decodeMessage(messageBytes: Uint8Array): Message {
  return normaliseMessage(getCompiledTransactionMessageDecoder().decode(messageBytes));
}

/** Port of upstream hashCompiledAction for legacy and v0 messages without lookup tables. */
export function hashCompiledAction(message: Message, consumerIndex: number): Uint8Array {
  if (message.version === 1) throw new Error('upstream defines this digest for legacy and v0 messages only');
  if (message.usesLookupTables) throw new Error('unresolved address tables');
  const keys = message.staticAccounts;
  const { numSignerAccounts: signed, numReadonlySignerAccounts: roSigned, numReadonlyNonSignerAccounts: roUnsigned } = message.header;
  const ixs = message.instructions;
  if (keys.length > 256 || signed > keys.length || roSigned > signed || roUnsigned > keys.length - signed ||
      new Set(keys).size !== keys.length ||
      ixs.some((ix) => ix.programIndex >= keys.length || ix.accountIndices.some((i) => i >= keys.length))) {
    throw new Error('malformed message');
  }
  const ix = ixs[consumerIndex];
  if (!Number.isInteger(consumerIndex) || !ix) throw new Error('invalid consumer index');
  const writable = (i: number) => (i < signed ? i < signed - roSigned : i - signed < keys.length - signed - roUnsigned);
  const upgradeable = keys.includes(address('BPFLoaderUpgradeab1e11111111111111111111111'));
  const accounts = ix.accountIndices.map((i): ActionAccount => {
    const key = keys[i] as Address;
    const requested = writable(i);
    if (requested && RESERVED.has(key)) throw new Error('writable reserved account');
    return { address: key, isSigner: i < signed, isWritable: requested && (upgradeable || !ixs.some((o) => o.programIndex === i)) };
  });
  return hashAction(new Uint8Array(), accounts, ix.data);
}

export interface VerifierInstruction {
  index: number;
  name: string;
  discriminator: string;
  mode?: 'A' | 'B';
  /** Action hash the instruction commits to (Mode B), hex. */
  actionHash?: string;
  /** Consumer program named inside the instruction (AMD Mode B only). */
  consumerProgram?: Address;
  /** Workload key and launch measurement claimed by an AMD report in the instruction. */
  reportSigner?: Address;
  reportMeasurement?: string;
  malformed?: string;
}

const SNP_REPORT = 1184;

export function decodeVerifierInstruction(index: number, data: Uint8Array): VerifierInstruction {
  const disc = hex(data.subarray(0, 8));
  const out: VerifierInstruction = { index, discriminator: disc, name: INSTRUCTIONS[disc] ?? 'unrecognised verifier instruction' };
  const report = (offset: number) => {
    if (data.length < offset + SNP_REPORT) { out.malformed = 'truncated SNP report'; return; }
    const r = data.subarray(offset, offset + SNP_REPORT);
    out.reportSigner = getAddressDecoder().decode(r.subarray(0x50, 0x70));
    out.reportMeasurement = hex(r.subarray(0x90, 0xc0));
  };
  if (disc === 'f6f9640e66745c91') { out.mode = 'A'; report(16); }
  else if (disc === 'd1040aef038edffa') {
    out.mode = 'B';
    if (data.length < 80) out.malformed = 'too short';
    else { out.actionHash = hex(data.subarray(16, 48)); out.consumerProgram = getAddressDecoder().decode(data.subarray(48, 80)); report(80); }
  } else if (['6b4cb2a9d792175f', '68260cc783f04ea5', '1f022868459bea78'].includes(disc)) {
    if (data.length < 49 || (data[8] !== 0 && data[8] !== 1)) out.malformed = 'bad header';
    else { out.mode = data[8] === 1 ? 'B' : 'A'; if (out.mode === 'B') out.actionHash = hex(data.subarray(17, 49)); }
  }
  return out;
}

export interface ModeBPair {
  verifierIndex: number;
  consumerIndex: number;
  consumerProgram: Address | null;
  committedActionHash: string;
  recomputedActionHash: string | null;
  actionHashMatches: boolean;
  consumerProgramMatches: boolean | null;
  note?: string;
}

export interface MessageInspection {
  programs: Address[];
  verifierInstructions: VerifierInstruction[];
  modeB: ModeBPair[];
}

/** Find verifier instructions and recompute each Mode B commitment against the instruction that follows it. */
export function inspectMessage(message: Message, verifierProgram: Address = VERIFIER_PROGRAM_ID): MessageInspection {
  const keys = message.staticAccounts;
  const programs = message.instructions.map((ix) => keys[ix.programIndex] as Address);
  const verifierInstructions = message.instructions.flatMap((ix, i) => (programs[i] === verifierProgram ? [decodeVerifierInstruction(i, ix.data)] : []));
  const modeB = verifierInstructions.filter((v) => v.mode === 'B' && v.actionHash).map((v): ModeBPair => {
    const consumerIndex = v.index + 1;
    const consumerProgram = programs[consumerIndex] ?? null;
    let recomputed: string | null = null;
    let note: string | undefined;
    try {
      recomputed = consumerProgram ? hex(hashCompiledAction(message, consumerIndex)) : null;
      if (!consumerProgram) note = 'no instruction follows the verifier instruction';
    } catch (error) {
      note = `not recomputed: ${error instanceof Error ? error.message : 'error'}`;
    }
    return {
      verifierIndex: v.index, consumerIndex, consumerProgram,
      committedActionHash: v.actionHash as string,
      recomputedActionHash: recomputed,
      actionHashMatches: recomputed !== null && recomputed === v.actionHash,
      consumerProgramMatches: v.consumerProgram ? v.consumerProgram === consumerProgram : null,
      ...(note ? { note } : {}),
    };
  });
  return { programs, verifierInstructions, modeB };
}

export interface TransactionInspection extends MessageInspection {
  signature: string;
  found: boolean;
  succeeded: boolean;
  error: string | null;
  slot: string | null;
  blockTime: string | null;
  version: 'legacy' | 0 | 1 | null;
}

export async function inspectTransaction(rpc: SolanaRpc, signatureInput: unknown, verifierProgram: Address = VERIFIER_PROGRAM_ID): Promise<TransactionInspection> {
  if (typeof signatureInput !== 'string' || !isSignature(signatureInput)) throw new TypeError('signature must be a base58 transaction signature');
  const tx = await rpc.getTransaction(signatureInput, { encoding: 'base64', maxSupportedTransactionVersion: 1, commitment: 'confirmed' })
    .send({ abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
  const empty = { programs: [], verifierInstructions: [], modeB: [] };
  if (!tx) return { signature: signatureInput, found: false, succeeded: false, error: null, slot: null, blockTime: null, version: null, ...empty };
  const { messageBytes } = getTransactionDecoder().decode(base64Bytes(tx.transaction));
  const message = decodeMessage(Uint8Array.from(messageBytes));
  const err = tx.meta?.err ?? null;
  return {
    signature: signatureInput,
    found: true,
    succeeded: tx.meta !== null && err === null,
    error: err === null ? null : JSON.stringify(err, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
    slot: tx.slot.toString(),
    blockTime: tx.blockTime === null ? null : new Date(Number(tx.blockTime) * 1000).toISOString(),
    version: message.version,
    ...inspectMessage(message, verifierProgram),
  };
}
