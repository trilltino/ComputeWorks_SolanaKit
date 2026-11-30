// Public transaction inspection for Solana Confidential Compute. Instruction
// discriminators and Mode B field offsets follow solana-foundation/confidential-compute
// (Apache-2.0) at 53e4e42dd4557013af2fb5781d652bb434f77550
// (programs/solana-confidential-compute-verifier/src/payload.rs and processor.rs;
// bins/solana-confidential-compute-sidecar/src/server.rs, mode_b_action_hash).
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
import { decodeRpcTransaction, type CompiledMessage } from '../solana/message.ts';
import {
  deadlineSignal,
  jsonBigintReplacer,
  toHex,
  type CallOptions,
  type SolanaRpc,
} from '../solana/rpc.ts';
import { hashCompiledAction } from './action-hash.ts';
import { VERIFIER_PROGRAM_ID } from './accounts.ts';

/** Upstream's discriminator constants. Several do not follow Anchor's sha256("global:<name>") rule. */
const INSTRUCTIONS: Readonly<Record<string, string>> = Object.freeze({
  f6f9640e66745c91: 'verify_and_register (AMD SEV-SNP, Mode A)',
  d1040aef038edffa: 'verify_atomic_with_nonce (AMD SEV-SNP, Mode B)',
  '4113c39543db194b': 'verify_atomic (legacy, fails closed upstream)',
  '6b4cb2a9d792175f': 'verify_nitro_attestation (AWS Nitro)',
  '68260cc783f04ea5': 'verify_google_jwt (GCP Confidential Space)',
  '1f022868459bea78': 'verify_nvidia_attestation (NVIDIA, disabled upstream)',
  '46b7ab8ca8893695': 'issue_tdx_challenge (Intel TDX)',
  d29b5f257dae4d49: 'verify_tdx_qe_report (Intel TDX, step 1 of Mode A)',
  adef7cd6f5b91789: 'verify_tdx_quote (Intel TDX, step 2 of Mode A)',
  '5a350059a4466bba': 'init_policy_registry',
  '159bf59a648a2aa6': 'set_backend_policy',
  fdc5d3d1cd56162b: 'set_gcp_tenant_policy',
  e39672d98eac64e4: 'update_policy',
  '89d46047de058568': 'rotate_root_cert',
  e441d147f2878311: 'register_vcek',
  '5122f33b40451d59': 'revoke_vcek',
  '7ac3e874cb89db0e': 'register_jwks_key',
  b8660c2d63802910: 'revoke_jwks_key',
  f8e197231c0f550c: 'rotate_authority',
  ae09428a02bf513d: 'revoke_attested_signer',
  '853053a4ba8512e3': 'close_attested_signer',
  '1dff2a44654ca16e': 'close_stale_nonce',
});
const VERIFY_AND_REGISTER = 'f6f9640e66745c91';
const VERIFY_ATOMIC_WITH_NONCE = 'd1040aef038edffa';
/** Instructions that carry a mode byte at offset 8 (0 = Mode A, 1 = Mode B) and a Mode B action hash at 17..49. */
const MODE_BYTE_INSTRUCTIONS: ReadonlySet<string> = new Set([
  '6b4cb2a9d792175f',
  '68260cc783f04ea5',
  '1f022868459bea78',
]);
const SNP_REPORT_SIZE = 1184;
/**
 * Upstream VERIFY_ATOMIC_WITH_NONCE_IX_LEN (sdks/typescript/src/index.ts): discriminator, 72-byte
 * header, raw SNP report and nonce bump, 1,265 bytes. On its own it exceeds PACKET_DATA_SIZE, so no
 * legacy or v0 AMD Mode B transaction exists; upstream's builders throw PacketTooLargeError. A
 * 4,096-byte v1 transaction could hold it, but upstream's Mode B builders do not make one.
 */
export const AMD_MODE_B_INSTRUCTION_DATA_SIZE = 8 + 72 + SNP_REPORT_SIZE + 1;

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

export function decodeVerifierInstruction(index: number, data: Uint8Array): VerifierInstruction {
  if (data.length < 8) {
    return {
      index,
      discriminator: toHex(data),
      name: 'unrecognised verifier instruction',
      malformed: 'shorter than a discriminator',
    };
  }
  const discriminator = toHex(data.subarray(0, 8));
  const decoded: VerifierInstruction = {
    index,
    discriminator,
    name: INSTRUCTIONS[discriminator] ?? 'unrecognised verifier instruction',
  };
  const readSnpReport = (offset: number) => {
    if (data.length < offset + SNP_REPORT_SIZE) {
      decoded.malformed = 'truncated SNP report';
      return;
    }
    const report = data.subarray(offset, offset + SNP_REPORT_SIZE);
    decoded.reportSigner = getAddressDecoder().decode(report.subarray(0x50, 0x70));
    decoded.reportMeasurement = toHex(report.subarray(0x90, 0xc0));
  };

  if (discriminator === VERIFY_AND_REGISTER) {
    decoded.mode = 'A';
    readSnpReport(16);
  } else if (discriminator === VERIFY_ATOMIC_WITH_NONCE) {
    decoded.mode = 'B';
    if (data.length < 80) {
      decoded.malformed = 'too short';
    } else {
      decoded.actionHash = toHex(data.subarray(16, 48));
      decoded.consumerProgram = getAddressDecoder().decode(data.subarray(48, 80));
      readSnpReport(80);
    }
  } else if (MODE_BYTE_INSTRUCTIONS.has(discriminator)) {
    if (data.length < 49 || (data[8] !== 0 && data[8] !== 1)) {
      decoded.malformed = 'bad header';
    } else {
      decoded.mode = data[8] === 1 ? 'B' : 'A';
      if (decoded.mode === 'B') decoded.actionHash = toHex(data.subarray(17, 49));
    }
  }
  return decoded;
}

/** Find verifier instructions and recompute each Mode B commitment against the instruction that follows it. */
export function inspectMessage(
  message: CompiledMessage,
  verifierProgramId: Address = VERIFIER_PROGRAM_ID,
): MessageInspection {
  const programs = message.instructions.map((instruction) => {
    const program = message.staticAccounts[instruction.programIndex];
    if (program === undefined) throw new Error('malformed message: program index out of range');
    return program;
  });
  const verifierInstructions = message.instructions.flatMap((instruction, index) =>
    programs[index] === verifierProgramId ? [decodeVerifierInstruction(index, instruction.data)] : [],
  );
  const modeB = verifierInstructions
    .filter((verifier) => verifier.mode === 'B' && verifier.actionHash !== undefined)
    .map((verifier) => pairWithConsumer(message, programs, verifier));
  return { programs, verifierInstructions, modeB };
}

export async function inspectTransaction(
  rpc: SolanaRpc,
  signatureInput: unknown,
  options: CallOptions & { verifierProgramId?: Address; commitment?: 'confirmed' | 'finalized' } = {},
): Promise<TransactionInspection> {
  if (typeof signatureInput !== 'string' || !isSignature(signatureInput)) {
    throw new TypeError('signature must be a base58 transaction signature');
  }
  const commitment = options.commitment ?? 'finalized';
  const response = await rpc
    .getTransaction(signatureInput, { encoding: 'base64', maxSupportedTransactionVersion: 1, commitment })
    .send({ abortSignal: deadlineSignal(options) });
  const base = { signature: signatureInput, commitment };
  if (!response) {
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

  const decoded = decodeRpcTransaction(response);
  const firstSignature = decoded.signatures[decoded.message.staticAccounts[0] as Address];
  if (!firstSignature || getBase58Decoder().decode(firstSignature) !== signatureInput) {
    throw new Error('RPC returned a different transaction than the one requested');
  }
  const executionError = response.meta?.err ?? null;
  const blockTime =
    response.blockTime !== null && response.blockTime > 0n && response.blockTime < 253_402_300_800n
      ? new Date(Number(response.blockTime) * 1000).toISOString()
      : null;
  return {
    ...base,
    found: true,
    succeeded: response.meta !== null && executionError === null,
    error: executionError === null ? null : JSON.stringify(executionError, jsonBigintReplacer),
    slot: response.slot.toString(),
    blockTime,
    version: decoded.message.version,
    ...inspectMessage(decoded.message, options.verifierProgramId ?? VERIFIER_PROGRAM_ID),
  };
}

function pairWithConsumer(
  message: CompiledMessage,
  programs: Address[],
  verifier: VerifierInstruction,
): ModeBPair {
  const consumerIndex = verifier.index + 1;
  const consumerProgram = programs[consumerIndex] ?? null;
  let recomputed: string | null = null;
  let note: string | undefined;
  if (!consumerProgram) {
    note = 'no instruction follows the verifier instruction';
  } else {
    try {
      recomputed = toHex(hashCompiledAction(message, consumerIndex));
    } catch (error) {
      note = `not recomputed: ${error instanceof Error ? error.message : 'error'}`;
    }
  }
  return {
    verifierIndex: verifier.index,
    consumerIndex,
    consumerProgram,
    instructionWellFormed: verifier.malformed === undefined,
    committedActionHash: verifier.actionHash as string,
    recomputedActionHash: recomputed,
    actionHashMatches: recomputed !== null && recomputed === verifier.actionHash,
    consumerProgramMatches: verifier.consumerProgram ? verifier.consumerProgram === consumerProgram : null,
    ...(note ? { note } : {}),
  };
}
