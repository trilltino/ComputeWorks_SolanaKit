// Wallet primitives, each a separate step: load a key, build a transaction, sign
// it, submit it, confirm it. Plus ordinary Ed25519 message signing. Adapted from the
// author's CoralOS agent-runtime signer (MIT); rewritten for Solana Kit.
//
// Functions take Kit's signer interfaces rather than key pairs, so wallet adapters
// and remote signers work without exposing private keys. An ordinary signature
// proves who signed some bytes, nothing about where the key lives.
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
  type KeyPairSigner,
  type MessagePartialSigner,
  type Signature,
  type SignatureBytes,
  type TransactionMessageWithBlockhashLifetime,
  type TransactionSigner,
} from '@solana/kit';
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
  const { value: blockhash } = await rpc
    .getLatestBlockhash({ commitment: 'confirmed' })
    .send({ abortSignal: deadlineSignal(options) });
  return pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayerSigner(from, message),
    (message) => setTransactionMessageLifetimeUsingBlockhash(blockhash, message),
    (message) =>
      appendTransactionMessageInstruction(
        getTransferSolInstruction({ source: from, destination, amount }),
        message,
      ),
  );
}

type SignableBlockhashMessage = Parameters<typeof signTransactionMessageWithSigners>[0] &
  TransactionMessageWithBlockhashLifetime;

export interface SignedTransaction {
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
 * Submission only: sends exactly once and returns the signature. Makes two RPC calls:
 * getGenesisHash, to refuse mainnet unless `allowMainnet`, then sendTransaction.
 * A returned signature means the node accepted the transaction, not that it executed:
 * call confirmTransaction. Do not resubmit a transaction whose outcome is unknown.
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

export type Confirmation =
  | { status: 'confirmed' | 'finalized'; slot: string }
  | { status: 'failed'; slot: string; error: string }
  /** Not found after its blockhash expired at finalized commitment: it can no longer execute. */
  | { status: 'expired' }
  /** The deadline passed first. The transaction may still execute; check again before rebuilding. */
  | { status: 'unknown'; reason: string };

/**
 * Poll until the transaction reaches `commitment`, fails, or its own blockhash
 * lifetime expires. Uses the lifetime the transaction was signed with, never a new blockhash.
 */
export async function confirmTransaction(
  rpc: SolanaRpc,
  signed: Pick<SignedTransaction, 'signature' | 'lastValidBlockHeight'>,
  options: CallOptions & { commitment?: 'confirmed' | 'finalized'; pollIntervalMs?: number } = {},
): Promise<Confirmation> {
  const target = options.commitment ?? 'confirmed';
  const abortSignal = deadlineSignal({
    timeoutMs: options.timeoutMs ?? 90_000,
    ...(options.signal ? { signal: options.signal } : {}),
  });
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
        if (status.err !== null) {
          return {
            status: 'failed',
            slot: status.slot.toString(),
            error: JSON.stringify(status.err, jsonBigintReplacer),
          };
        }
        if (status.confirmationStatus === 'finalized') {
          return { status: 'finalized', slot: status.slot.toString() };
        }
        if (target === 'confirmed' && status.confirmationStatus === 'confirmed') {
          return { status: 'confirmed', slot: status.slot.toString() };
        }
      } else if (finalizedHeight > signed.lastValidBlockHeight) {
        return { status: 'expired' };
      }
      await sleep(options.pollIntervalMs ?? 1000, undefined, { signal: abortSignal });
    }
  } catch (error) {
    if (abortSignal.aborted) {
      return { status: 'unknown', reason: 'deadline passed before the outcome was known' };
    }
    return { status: 'unknown', reason: safeErrorMessage(error) };
  }
}
