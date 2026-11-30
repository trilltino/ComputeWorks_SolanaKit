// A uniform, validated view of compiled Solana transaction messages (legacy, v0
// and v1), decoded with Kit. Used to inspect transactions without trusting them.
import {
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type CompiledTransactionMessage,
  type SignatureBytes,
} from '@solana/kit';

export interface CompiledInstruction {
  programIndex: number;
  accountIndices: readonly number[];
  data: Uint8Array;
}

export interface CompiledMessage {
  version: 'legacy' | 0 | 1;
  header: {
    numSignerAccounts: number;
    numReadonlySignerAccounts: number;
    numReadonlyNonSignerAccounts: number;
  };
  staticAccounts: readonly Address[];
  /** Number of addresses loaded from v0 address lookup tables. Their keys are not in the message. */
  lookupAccountCount: number;
  instructions: readonly CompiledInstruction[];
}

/** Normalise Kit's compiled message and reject structurally impossible ones. */
function normaliseMessage(m: CompiledTransactionMessage): CompiledMessage {
  const instructions: CompiledInstruction[] =
    m.version === 1
      ? m.instructionHeaders.map((h, i) => ({
          programIndex: h.programAccountIndex,
          accountIndices: [...(m.instructionPayloads[i]?.instructionAccountIndices ?? [])],
          data: Uint8Array.from(m.instructionPayloads[i]?.instructionData ?? []),
        }))
      : m.instructions.map((ix) => ({
          programIndex: ix.programAddressIndex,
          accountIndices: [...(ix.accountIndices ?? [])],
          data: Uint8Array.from(ix.data ?? []),
        }));
  const lookupAccountCount =
    m.version === 0
      ? (m.addressTableLookups ?? []).reduce(
          (n, t) => n + t.writableIndexes.length + t.readonlyIndexes.length,
          0,
        )
      : 0;
  const message: CompiledMessage = {
    version: m.version,
    header: m.header,
    staticAccounts: m.staticAccounts,
    lookupAccountCount,
    instructions,
  };
  const problem = messageProblem(message);
  if (problem) throw new Error(`malformed message: ${problem}`);
  return message;
}

/** Why a message could never be valid on Solana, or null. Use it on messages built by hand. */
export function messageProblem(m: CompiledMessage): string | null {
  const keys = m.staticAccounts.length;
  const {
    numSignerAccounts: signed,
    numReadonlySignerAccounts: roSigned,
    numReadonlyNonSignerAccounts: roUnsigned,
  } = m.header;
  if (signed < 1 || signed > keys || roSigned >= signed || roUnsigned > keys - signed) {
    return 'invalid header';
  }
  if (new Set(m.staticAccounts).size !== keys) return 'duplicate static account';
  for (const ix of m.instructions) {
    // Program ids must be static keys; instruction accounts may also come from lookup tables.
    if (ix.programIndex >= keys) return 'program index out of range';
    if (ix.accountIndices.some((i) => i >= keys + m.lookupAccountCount)) return 'account index out of range';
  }
  return null;
}

export function decodeMessage(messageBytes: Uint8Array): CompiledMessage {
  return normaliseMessage(getCompiledTransactionMessageDecoder().decode(messageBytes));
}

export interface DecodedTransaction {
  messageBytes: Uint8Array;
  signatures: Readonly<Record<Address, SignatureBytes | null>>;
  message: CompiledMessage;
}

export function decodeWireTransaction(wire: Uint8Array): DecodedTransaction {
  const tx = getTransactionDecoder().decode(wire);
  const messageBytes = Uint8Array.from(tx.messageBytes);
  return { messageBytes, signatures: tx.signatures, message: decodeMessage(messageBytes) };
}

/** Index-based privilege rules from the message header (before any runtime demotion). */
export const isSignerIndex = (m: CompiledMessage, i: number): boolean => i < m.header.numSignerAccounts;
export const isWritableIndex = (m: CompiledMessage, i: number): boolean => {
  const {
    numSignerAccounts: signed,
    numReadonlySignerAccounts: roSigned,
    numReadonlyNonSignerAccounts: roUnsigned,
  } = m.header;
  return i < signed ? i < signed - roSigned : i < m.staticAccounts.length - roUnsigned;
};
