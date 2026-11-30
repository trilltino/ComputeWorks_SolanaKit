// Wallet primitives, each a separate step: load an identity, construct a
// transaction, sign it, and (only when the caller asks) submit it. Plus ordinary
// Ed25519 message signing and verification.
//
// Adapted from CoralOS packages/agent-runtime/src/solana/signer.ts (MIT, Solana
// Foundation). Dropped: the provider registry, Privy, env-var secret keys and the
// combined sign-and-send helper. Amounts are lamports as bigint (the original
// rounded floats), and signing never broadcasts.
//
// Ordinary signatures prove who signed some bytes. They say nothing about where the
// key lives or what the signer was allowed to do.
import { readFileSync } from 'node:fs';
import {
  appendTransactionMessageInstruction, createKeyPairSignerFromBytes, createTransactionMessage,
  generateKeyPairSigner, getBase64EncodedWireTransaction, getPublicKeyFromAddress, getSignatureFromTransaction,
  isSignatureBytes, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signBytes,
  signTransactionMessageWithSigners, verifySignature,
  type Address, type KeyPairSigner, type SignatureBytes,
} from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { parseAddress, DEFAULT_TIMEOUT_MS, type SolanaRpc } from './rpc.ts';

/** Load a development wallet from a `solana-keygen` JSON file (64 numbers). Never commit one. */
export async function loadKeypairFile(path: string): Promise<KeyPairSigner> {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length !== 64 || !parsed.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    throw new Error('Keypair file must be a JSON array of 64 bytes (solana-keygen format)');
  }
  return createKeyPairSignerFromBytes(Uint8Array.from(parsed));
}

/** Fresh, non-extractable key for tests and examples. Not hardware-backed. */
export const generateDevKey = (): Promise<KeyPairSigner> => generateKeyPairSigner();

export async function signMessage(signer: KeyPairSigner, message: Uint8Array): Promise<SignatureBytes> {
  return signBytes(signer.keyPair.privateKey, message);
}

/** True only if `signature` is a valid Ed25519 signature by `signer` over exactly `message`. */
export async function verifyMessage(signer: unknown, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  const key = await getPublicKeyFromAddress(parseAddress(signer, 'signer'));
  return isSignatureBytes(signature) && verifySignature(key, signature, message);
}

/** Construction only: a SOL transfer message with a recent blockhash. Nothing is signed. */
export async function buildSolTransfer(rpc: SolanaRpc, from: KeyPairSigner, to: unknown, lamports: bigint) {
  if (lamports <= 0n) throw new RangeError('lamports must be positive');
  const destination: Address = parseAddress(to, 'recipient');
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment: 'confirmed' })
    .send({ abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
  return pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(from, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstruction(getTransferSolInstruction({ source: from, destination, amount: lamports }), m),
  );
}

/** Signing only: returns the signed transaction and its signature. No network access. */
export async function signTransfer(message: Awaited<ReturnType<typeof buildSolTransfer>>) {
  const transaction = await signTransactionMessageWithSigners(message);
  return { transaction, signature: getSignatureFromTransaction(transaction), wireBase64: getBase64EncodedWireTransaction(transaction) };
}

/** Submission: an explicit, separate call. Returns the signature; confirm it before relying on it. */
export async function submitTransaction(rpc: SolanaRpc, signed: Awaited<ReturnType<typeof signTransfer>>): Promise<string> {
  return rpc.sendTransaction(signed.wireBase64, { encoding: 'base64', preflightCommitment: 'confirmed' })
    .send({ abortSignal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) });
}
