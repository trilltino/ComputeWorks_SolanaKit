// Separate build, sign, submit and confirm primitives, adapted from CoralOS (MIT).
// Kit signer interfaces support wallets and remote signers without exposing private keys.
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSignableMessage,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  isSignatureBytes,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  verifySignature,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type MessagePartialSigner,
  type Signature,
  type SignatureBytes,
  type TransactionMessageWithBlockhashLifetime,
  type TransactionSigner,
} from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  jsonBigintReplacer,
  deadlineSignal,
  getClusterNetwork,
  parseAddress,
  parseAmount,
  safeErrorMessage,
  SOLANA_NETWORKS,
  type CallOptions,
  type SolanaRpc,
} from './rpc.ts';

/** Longest memo built here, in UTF-8 bytes: room for a record hash and a label. */
const MAX_MEMO_BYTES = 512;

/** Load a development wallet from a `solana-keygen` JSON file. Kit checks the public key matches the private key. */
export async function loadKeypairFile(path: string): Promise<KeyPairSigner> {
  if (statSync(path).size > 1024) throw new Error('Keypair file is too large to be a solana-keygen keypair');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error('Keypair file is not valid JSON'); // never echo the file contents
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 64 ||
    !parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  ) {
    throw new Error('Keypair file must be a JSON array of 64 bytes (solana-keygen format)');
  }
  try {
    return await createKeyPairSignerFromBytes(Uint8Array.from(parsed));
  } catch {
    throw new Error('Keypair file does not hold a matching Ed25519 key pair');
  }
}

/** A fresh, non-extractable key for tests and examples. Not hardware-backed. */
export const generateDevKey = (): Promise<KeyPairSigner> => generateKeyPairSigner();

export async function signMessage(
  signer: MessagePartialSigner,
  message: Uint8Array,
): Promise<SignatureBytes> {
  const [signatures] = await signer.signMessages([createSignableMessage(message)]);
  const signature = signatures?.[signer.address];
  if (!signature || !isSignatureBytes(signature)) {
    throw new Error('Signer returned no signature for its address');
  }
  return signature;
}

/** True only if `signature` is a valid Ed25519 signature by `signer` over exactly `message`. */
export async function verifyMessage(
  signer: unknown,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  const key = await getPublicKeyFromAddress(parseAddress(signer, 'signer'));
  return isSignatureBytes(signature) && verifySignature(key, signature, message);
}

/** Construction only: a v0 SOL transfer with a recent blockhash. One RPC call; nothing is signed. */
export async function buildSolTransfer(
  rpc: SolanaRpc,
  from: TransactionSigner,
  to: unknown,
  lamports: bigint | string,
  options: CallOptions = {},
) {
  const amount = parseAmount(lamports, 'lamports', { positive: true });
  const destination = parseAddress(to, 'recipient');
  const transfer = getTransferSolInstruction({ source: from, destination, amount });
  return buildMessage(rpc, from, transfer, options);
}

/**
 * Construction only: a v0 memo that `signer` signs and pays for, such as the hash of a record.
 * A memo is public and permanent: never put secrets or private data in it. One RPC call.
 */
export async function buildMemo(
  rpc: SolanaRpc,
  signer: TransactionSigner,
  memo: unknown,
  options: CallOptions = {},
) {
  // Listing the signer makes the Memo program verify and log who approved the text.
  const instruction = getAddMemoInstruction({ memo: parseMemo(memo), signers: [signer] });
  return buildMessage(rpc, signer, instruction, options);
}

type SignableBlockhashMessage = Parameters<typeof signTransactionMessageWithSigners>[0] &
  TransactionMessageWithBlockhashLifetime;

interface SignedTransaction {
  signature: Signature;
  wireBase64: Base64EncodedWireTransaction;
  /** The blockhash lifetime the transaction was signed with. It cannot land after this block height. */
  lastValidBlockHeight: bigint;
}

/** Signing only: no network access. Works for any message whose signers are attached. */
export async function signTransaction(message: SignableBlockhashMessage): Promise<SignedTransaction> {
  const transaction = await signTransactionMessageWithSigners(message);
  return {
    signature: getSignatureFromTransaction(transaction),
    wireBase64: getBase64EncodedWireTransaction(transaction),
    lastValidBlockHeight: message.lifetimeConstraint.lastValidBlockHeight,
  };
}

/**
 * Submit exactly once after checking the cluster. Acceptance is not execution;
 * confirm separately and never blindly resubmit an unknown outcome.
 */
export async function submitTransaction(
  rpc: SolanaRpc,
  signed: SignedTransaction,
  options: CallOptions & { allowMainnet?: boolean } = {},
): Promise<Signature> {
  const abortSignal = deadlineSignal(options);
  if (
    !options.allowMainnet &&
    (await getClusterNetwork(rpc, { signal: abortSignal })) === SOLANA_NETWORKS.mainnet
  ) {
    throw new Error('Refusing to submit to mainnet without allowMainnet: true');
  }
  const signature = await rpc
    .sendTransaction(signed.wireBase64, { encoding: 'base64', preflightCommitment: 'confirmed' })
    .send({ abortSignal });
  if (signature !== signed.signature) {
    throw new Error('RPC returned a signature that is not the submitted transaction');
  }
  return signature;
}

type Confirmation =
  | { status: 'confirmed' | 'finalized'; slot: string }
  | { status: 'failed'; slot: string; error: string }
  /** Not found after its blockhash expired at finalized commitment: it can no longer execute. */
  | { status: 'expired' }
  /** The deadline passed first. The transaction may still execute; check again before rebuilding. */
  | { status: 'unknown'; reason: string };

/** Confirm, fail or expire against the transaction's original blockhash lifetime. */
export async function confirmTransaction(
  rpc: SolanaRpc,
  signed: Pick<SignedTransaction, 'signature' | 'lastValidBlockHeight'>,
  options: CallOptions & { commitment?: 'confirmed' | 'finalized'; pollIntervalMs?: number } = {},
): Promise<Confirmation> {
  const target = options.commitment ?? 'confirmed';
  const abortSignal = deadlineSignal({ ...options, timeoutMs: options.timeoutMs ?? 90_000 });
  try {
    for (;;) {
      const [
        {
          value: [status],
        },
        finalizedHeight,
      ] = await Promise.all([
        rpc.getSignatureStatuses([signed.signature]).send({ abortSignal }),
        rpc.getBlockHeight({ commitment: 'finalized' }).send({ abortSignal }),
      ]);
      if (status) {
        const slot = status.slot.toString();
        if (status.err !== null) {
          return { status: 'failed', slot, error: JSON.stringify(status.err, jsonBigintReplacer) };
        }
        const reached = status.confirmationStatus;
        if (reached === 'finalized' || (reached === 'confirmed' && target === 'confirmed')) {
          return { status: reached, slot };
        }
      } else if (finalizedHeight > signed.lastValidBlockHeight) {
        return { status: 'expired' };
      }
      await sleep(options.pollIntervalMs ?? 1000, undefined, { signal: abortSignal });
    }
  } catch (error) {
    const reason = abortSignal.aborted
      ? 'deadline passed before the outcome was known'
      : safeErrorMessage(error);
    return { status: 'unknown', reason };
  }
}

/** A v0 message holding one instruction, with a confirmed blockhash lifetime. */
async function buildMessage<TInstruction extends Instruction>(
  rpc: SolanaRpc,
  feePayer: TransactionSigner,
  instruction: TInstruction,
  options: CallOptions,
) {
  const { value: blockhash } = await rpc
    .getLatestBlockhash({ commitment: 'confirmed' })
    .send({ abortSignal: deadlineSignal(options) });
  return pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayerSigner(feePayer, message),
    (message) => setTransactionMessageLifetimeUsingBlockhash(blockhash, message),
    (message) => appendTransactionMessageInstruction(instruction, message),
  );
}

function parseMemo(value: unknown): string {
  // A lone surrogate is replaced on encoding, so the chain would record different text.
  if (typeof value !== 'string' || Buffer.from(value, 'utf8').toString('utf8') !== value) {
    throw new TypeError('memo must be a well-formed string');
  }
  const length = Buffer.byteLength(value);
  if (length < 1 || length > MAX_MEMO_BYTES) {
    throw new RangeError(`memo must be 1 to ${MAX_MEMO_BYTES} UTF-8 bytes`);
  }
  return value;
}
