// A uniform, validated view of compiled Solana transaction messages (legacy, v0 and
// v1), decoded with Kit. Used to inspect transactions without trusting them.
import {
  decodeTransactionFromRpcResponse,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Base64EncodedDataResponse,
  type CompiledTransactionMessage,
  type SignatureBytes,
} from '@solana/kit';

/** Largest serialized legacy or v0 transaction a cluster accepts (bytes). */
export const PACKET_DATA_SIZE = 1232;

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

export interface DecodedTransaction {
  messageBytes: Uint8Array;
  signatures: Readonly<Record<Address, SignatureBytes | null>>;
  message: CompiledMessage;
}

/** A transaction read from RPC: the wire transaction plus what its execution loaded. */
export interface DecodedRpcTransaction extends DecodedTransaction {
  /** Kit's form, for walkInstructions() from @solana/kit. */
  compiledMessage: CompiledTransactionMessage;
  /** Lookup-table addresses recorded in the transaction's own metadata, not fetched again. */
  loadedAddresses: { writable: readonly Address[]; readonly: readonly Address[] };
}

export function decodeMessage(messageBytes: Uint8Array): CompiledMessage {
  return normaliseMessage(getCompiledTransactionMessageDecoder().decode(messageBytes));
}

export function decodeWireTransaction(wire: Uint8Array): DecodedTransaction {
  const transaction = getTransactionDecoder().decode(wire);
  const messageBytes = Uint8Array.from(transaction.messageBytes);
  return { messageBytes, signatures: transaction.signatures, message: decodeMessage(messageBytes) };
}

/** The parts of a getTransaction response (`encoding: 'base64'`) that decoding needs. */
export interface Base64TransactionResponse {
  transaction: Base64EncodedDataResponse;
  meta?: unknown;
}

/** Decode a getTransaction response fetched with `encoding: 'base64'`, using Kit's introspection. */
export function decodeRpcTransaction(response: Base64TransactionResponse): DecodedRpcTransaction {
  // The message version is read from the wire bytes; meta supplies the loaded lookup-table addresses.
  const decoded = decodeTransactionFromRpcResponse({
    transaction: response.transaction,
    meta: response.meta,
  });
  const messageBytes = Uint8Array.from(decoded.transaction.messageBytes);
  return {
    messageBytes,
    signatures: decoded.transaction.signatures,
    message: decodeMessage(messageBytes),
    compiledMessage: decoded.compiledMessage,
    loadedAddresses: decoded.loadedAddresses,
  };
}

/** Why a message could never be valid on Solana, or null. Use it on messages built by hand. */
export function messageProblem(message: CompiledMessage): string | null {
  const keyCount = message.staticAccounts.length;
  const {
    numSignerAccounts: signed,
    numReadonlySignerAccounts: readonlySigned,
    numReadonlyNonSignerAccounts: readonlyUnsigned,
  } = message.header;
  // The fee payer must be a writable signer, so read-only signers are strictly fewer than signers.
  if (signed < 1 || signed > keyCount || readonlySigned >= signed || readonlyUnsigned > keyCount - signed) {
    return 'invalid header';
  }
  if (new Set(message.staticAccounts).size !== keyCount) return 'duplicate static account';
  for (const instruction of message.instructions) {
    // Program ids must be static keys; instruction accounts may also come from lookup tables.
    if (instruction.programIndex >= keyCount) return 'program index out of range';
    if (instruction.accountIndices.some((index) => index >= keyCount + message.lookupAccountCount)) {
      return 'account index out of range';
    }
  }
  return null;
}

/** Index-based privilege rules from the message header, before any runtime demotion. */
export function isSignerIndex(message: CompiledMessage, index: number): boolean {
  return index < message.header.numSignerAccounts;
}

export function isWritableIndex(message: CompiledMessage, index: number): boolean {
  const {
    numSignerAccounts: signed,
    numReadonlySignerAccounts: readonlySigned,
    numReadonlyNonSignerAccounts: readonlyUnsigned,
  } = message.header;
  return index < signed
    ? index < signed - readonlySigned
    : index < message.staticAccounts.length - readonlyUnsigned;
}

/** Normalise Kit's compiled message and reject structurally impossible ones. */
function normaliseMessage(compiled: CompiledTransactionMessage): CompiledMessage {
  const instructions: CompiledInstruction[] =
    compiled.version === 1
      ? compiled.instructionHeaders.map((header, i) => ({
          programIndex: header.programAccountIndex,
          accountIndices: [...(compiled.instructionPayloads[i]?.instructionAccountIndices ?? [])],
          data: Uint8Array.from(compiled.instructionPayloads[i]?.instructionData ?? []),
        }))
      : compiled.instructions.map((instruction) => ({
          programIndex: instruction.programAddressIndex,
          accountIndices: [...(instruction.accountIndices ?? [])],
          data: Uint8Array.from(instruction.data ?? []),
        }));
  const lookups = compiled.version === 0 ? (compiled.addressTableLookups ?? []) : [];
  const lookupAccountCount = lookups.reduce(
    (count, table) => count + table.writableIndexes.length + table.readonlyIndexes.length,
    0,
  );
  const message: CompiledMessage = {
    version: compiled.version,
    header: compiled.header,
    staticAccounts: compiled.staticAccounts,
    lookupAccountCount,
    instructions,
  };
  const problem = messageProblem(message);
  if (problem) throw new Error(`malformed message: ${problem}`);
  return message;
}
