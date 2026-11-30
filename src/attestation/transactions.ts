// Public transaction inspection for Solana Confidential Compute. Instruction
// discriminators and Mode B field offsets follow solana-foundation/confidential-compute
// (Apache-2.0) at 53e4e42dd4557013af2fb5781d652bb434f77550
// (bins/solana-confidential-compute-sidecar/src/server.rs, mode_b_action_hash).
//
// Each result is a separate fact; none implies another:
//   instructionWellFormed   the verifier instruction has the fields this decoder expects
//   actionHashMatches       its committed action hash equals the next instruction's V3 hash
//   consumerProgramMatches  (AMD Mode B) the program named inside it is the next instruction's
//   succeeded               the transaction executed, so the program at that address accepted
//                           the instruction at the reported commitment
// This module does not re-verify hardware evidence, decide whether the verifier program
// is the one you trust, or show that any off-chain action was authorised.
import { getAddressDecoder, getBase58Decoder, isSignature, type Address } from '@solana/kit';
import { decodeWireTransaction, type CompiledMessage } from '../solana/message.ts';
import { accountData, bigintJson, deadline, hex, type CallOptions, type SolanaRpc } from '../solana/rpc.ts';
import { hashCompiledAction } from './action-hash.ts';
import { VERIFIER_PROGRAM_ID } from './accounts.ts';

const INSTRUCTIONS: Readonly<Record<string, string>> = Object.freeze({
  f6f9640e66745c91: 'verify_and_register (AMD SEV-SNP, Mode A)',
  d1040aef038edffa: 'verify_atomic_with_nonce (AMD SEV-SNP, Mode B)',
  '4113c39543db194b': 'verify_atomic (legacy, fails closed upstream)',
  '6b4cb2a9d792175f': 'verify_nitro_attestation (AWS Nitro)',
  '68260cc783f04ea5': 'verify_google_jwt (GCP Confidential Space)',
  '1f022868459bea78': 'verify_nvidia_attestation (NVIDIA, rejected by upstream consumers)',
  '5a350059a4466bba': 'init_policy_registry',
  '159bf59a648a2aa6': 'set_backend_policy',
  fdc5d3d1cd56162b: 'set_gcp_tenant_policy',
  e39672d98eac64e4: 'update_policy',
  '89d46047de058568': 'rotate_root_cert',
  '7ac3e874cb89db0e': 'register_jwks_key',
  b8660c2d63802910: 'revoke_jwks_key',
  f8e197231c0f550c: 'rotate_authority',
  ae09428a02bf513d: 'revoke_attested_signer',
  '5122f33b40451d59': 'revoke_vcek',
});
const SNP_REPORT = 1184;
const MODE_BYTE_INSTRUCTIONS = new Set(['6b4cb2a9d792175f', '68260cc783f04ea5', '1f022868459bea78']);

export interface VerifierInstruction {
  index: number;
  name: string;
  discriminator: string;
  mode?: 'A' | 'B';
  /** Action hash the instruction commits to (Mode B), hex. */
  actionHash?: string;
  /** Consumer program named inside the instruction (AMD Mode B only). */
  consumerProgram?: Address;
  /** Workload key and launch measurement claimed by an AMD report in the instruction. Claims, not verified here. */
  reportSigner?: Address;
  reportMeasurement?: string;
  malformed?: string;
}

export function decodeVerifierInstruction(index: number, data: Uint8Array): VerifierInstruction {
  if (data.length < 8) {
    return {
      index,
      discriminator: hex(data),
      name: 'unrecognised verifier instruction',
      malformed: 'shorter than a discriminator',
    };
  }
  const disc = hex(data.subarray(0, 8));
  const out: VerifierInstruction = {
    index,
    discriminator: disc,
    name: INSTRUCTIONS[disc] ?? 'unrecognised verifier instruction',
  };
  const report = (offset: number) => {
    if (data.length < offset + SNP_REPORT) {
      out.malformed = 'truncated SNP report';
      return;
    }
    const r = data.subarray(offset, offset + SNP_REPORT);
    out.reportSigner = getAddressDecoder().decode(r.subarray(0x50, 0x70));
    out.reportMeasurement = hex(r.subarray(0x90, 0xc0));
  };
  if (disc === 'f6f9640e66745c91') {
    out.mode = 'A';
    report(16);
  } else if (disc === 'd1040aef038edffa') {
    out.mode = 'B';
    if (data.length < 80) out.malformed = 'too short';
    else {
      out.actionHash = hex(data.subarray(16, 48));
      out.consumerProgram = getAddressDecoder().decode(data.subarray(48, 80));
      report(80);
    }
  } else if (MODE_BYTE_INSTRUCTIONS.has(disc)) {
    if (data.length < 49 || (data[8] !== 0 && data[8] !== 1)) out.malformed = 'bad header';
    else {
      out.mode = data[8] === 1 ? 'B' : 'A';
      if (out.mode === 'B') out.actionHash = hex(data.subarray(17, 49));
    }
  }
  return out;
}

export interface ModeBPair {
  verifierIndex: number;
  consumerIndex: number;
  consumerProgram: Address | null;
  instructionWellFormed: boolean;
  committedActionHash: string;
  recomputedActionHash: string | null;
  actionHashMatches: boolean;
  consumerProgramMatches: boolean | null;
  /** Why the hash was not recomputed (unsupported message format, no consumer, ...). */
  note?: string;
}

export interface MessageInspection {
  programs: Address[];
  verifierInstructions: VerifierInstruction[];
  modeB: ModeBPair[];
}

/** Find verifier instructions and recompute each Mode B commitment against the instruction that follows it. */
export function inspectMessage(
  message: CompiledMessage,
  verifierProgram: Address = VERIFIER_PROGRAM_ID,
): MessageInspection {
  const keys = message.staticAccounts;
  const programs = message.instructions.map((ix) => {
    const program = keys[ix.programIndex];
    if (program === undefined) throw new Error('malformed message: program index out of range');
    return program;
  });
  const verifierInstructions = message.instructions.flatMap((ix, i) =>
    programs[i] === verifierProgram ? [decodeVerifierInstruction(i, ix.data)] : [],
  );
  const modeB = verifierInstructions
    .filter((v) => v.mode === 'B' && v.actionHash !== undefined)
    .map((v): ModeBPair => {
      const consumerIndex = v.index + 1;
      const consumerProgram = programs[consumerIndex] ?? null;
      let recomputed: string | null = null;
      let note: string | undefined;
      if (!consumerProgram) note = 'no instruction follows the verifier instruction';
      else {
        try {
          recomputed = hex(hashCompiledAction(message, consumerIndex));
        } catch (error) {
          note = `not recomputed: ${error instanceof Error ? error.message : 'error'}`;
        }
      }
      return {
        verifierIndex: v.index,
        consumerIndex,
        consumerProgram,
        instructionWellFormed: v.malformed === undefined,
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
  /** Commitment the transaction was read at. Only 'finalized' cannot be rolled back. */
  commitment: 'confirmed' | 'finalized';
  found: boolean;
  succeeded: boolean;
  error: string | null;
  slot: string | null;
  blockTime: string | null;
  version: CompiledMessage['version'] | null;
}

export async function inspectTransaction(
  rpc: SolanaRpc,
  signatureInput: unknown,
  opts: CallOptions & { verifierProgram?: Address; commitment?: 'confirmed' | 'finalized' } = {},
): Promise<TransactionInspection> {
  if (typeof signatureInput !== 'string' || !isSignature(signatureInput)) {
    throw new TypeError('signature must be a base58 transaction signature');
  }
  const commitment = opts.commitment ?? 'finalized';
  const tx = await rpc
    .getTransaction(signatureInput, { encoding: 'base64', maxSupportedTransactionVersion: 1, commitment })
    .send({ abortSignal: deadline(opts) });
  const base = { signature: signatureInput, commitment };
  if (!tx) {
    return {
      ...base,
      found: false,
      succeeded: false,
      error: null,
      slot: null,
      blockTime: null,
      version: null,
      programs: [],
      verifierInstructions: [],
      modeB: [],
    };
  }
  const decoded = decodeWireTransaction(accountData(tx.transaction, 'transaction'));
  const first = decoded.signatures[decoded.message.staticAccounts[0] as Address];
  if (!first || getBase58Decoder().decode(first) !== signatureInput) {
    throw new Error('RPC returned a different transaction than the one requested');
  }
  const err = tx.meta?.err ?? null;
  const blockTime =
    tx.blockTime !== null && tx.blockTime > 0n && tx.blockTime < 253_402_300_800n
      ? new Date(Number(tx.blockTime) * 1000).toISOString()
      : null;
  return {
    ...base,
    found: true,
    succeeded: tx.meta !== null && err === null,
    error: err === null ? null : JSON.stringify(err, bigintJson),
    slot: tx.slot.toString(),
    blockTime,
    version: decoded.message.version,
    ...inspectMessage(decoded.message, opts.verifierProgram ?? VERIFIER_PROGRAM_ID),
  };
}
