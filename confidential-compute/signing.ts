// Attested signing through the sidecar's POST /v1/sign. The sidecar is not a general signer: at
// solana-foundation/confidential-compute 53e4e42dd4557013af2fb5781d652bb434f77550
// (bins/solana-confidential-compute-sidecar/src/server.rs screen_transaction,
// screen_consumer_identity; src/keys.rs sign_transaction) it signs only when
//   - it runs live (not dry run) with a confirmed, unexpired on-chain session;
//   - every instruction calls the verifier program (attestation discriminators only), the
//     Compute Budget program (bounded limits, zero price) or its one configured consumer program,
//     at least one calls the verifier, none calls the System Program, and no lookup table is used;
//   - each consumer instruction immediately follows its own nonce-protected Mode B verifier
//     instruction whose V3 action hash matches it, with evidence binding this workload key
//     (AMD SEV-SNP or AWS Nitro only). Mode A registration alone authorises no consumer action;
//   - the workload key is a required signer and not the fee payer.
// There is no route that signs arbitrary bytes or application output.
//
// requestAttestedSignature checks what it can before sending and verifies what comes back: the
// same message bytes, every other signature slot unchanged, and a valid Ed25519 signature by the
// key you expect. It never submits, and never falls back to another signer.
import {
  getBase58Decoder,
  getPublicKeyFromAddress,
  isSignature,
  verifySignature,
  type Address,
  type Signature,
} from '@solana/kit';
import { decodeWireTransaction, PACKET_DATA_SIZE, type DecodedTransaction } from '../solana/message.ts';
import { decodeBase64, isRecord, parseAddress, type CallOptions } from '../solana/rpc.ts';
import { errorReason, sidecarRequest, SidecarHttpError, type SidecarClient } from './sidecar.ts';

const MAX_SIGN_RESPONSE_BYTES = 8_192;

export interface AttestedSignature {
  signer: Address;
  signature: Signature;
  /** Base64 wire transaction: the request's message and signatures plus the workload signature. */
  signedTransaction: string;
}

/**
 * Ask the sidecar to add its workload signature to `transaction` (base64 wire, legacy or v0).
 * `expectedSigner` is the key you verified with verifySidecarIdentity. Have the fee payer and any
 * other signers sign after this call: their slots must be empty when it is sent.
 */
export async function requestAttestedSignature(
  client: SidecarClient,
  transaction: string,
  expectedSigner: string,
  options: CallOptions = {},
): Promise<AttestedSignature> {
  const signer = parseAddress(expectedSigner, 'expectedSigner');
  const sent = signableTransaction(decodeBase64(transaction, 'transaction'), signer);
  const response = await sidecarRequest(
    client,
    'POST',
    '/v1/sign',
    { body: { transaction }, maxResponseBytes: MAX_SIGN_RESPONSE_BYTES },
    options,
  );
  if (response.status !== 200) throw new SidecarHttpError(response.status, errorReason(response.body));
  return verifySignedResponse(response.body, sent, signer);
}

/** Refuse, before anything is sent, a transaction the sidecar cannot sign or that could not land. */
function signableTransaction(wire: Uint8Array, signer: Address): DecodedTransaction {
  if (wire.length > PACKET_DATA_SIZE) {
    throw new RangeError(`transaction is ${wire.length} bytes; a packet holds ${PACKET_DATA_SIZE}`);
  }
  const decoded = decodeWireTransaction(wire);
  const { message } = decoded;
  if (message.version !== 'legacy' && message.version !== 0) {
    throw new TypeError(`unsupported transaction format: version ${message.version} (legacy and v0 only)`);
  }
  if (message.lookupAccountCount > 0) {
    throw new TypeError('the sidecar refuses address lookup tables');
  }
  const index = message.staticAccounts.indexOf(signer);
  if (index < 0 || index >= message.header.numSignerAccounts) {
    throw new TypeError(`${signer} is not a required signer of this transaction`);
  }
  if (index === 0) throw new TypeError('the workload key must not be the fee payer');
  // Upstream reads the first eight body bytes as a u64 signature count
  // (server.rs deserialize_sign_transaction), but the wire format puts the fee payer's
  // signature in bytes 1..65: a signed fee-payer slot is refused there.
  const feePayer = message.staticAccounts[0];
  if (feePayer === undefined || decoded.signatures[feePayer] !== null) {
    throw new TypeError('the fee payer has already signed: add its signature after the sidecar');
  }
  if (decoded.signatures[signer] !== null) {
    throw new TypeError("the workload key's signature slot is already filled");
  }
  return decoded;
}

async function verifySignedResponse(
  body: unknown,
  sent: DecodedTransaction,
  signer: Address,
): Promise<AttestedSignature> {
  if (
    !isRecord(body) ||
    typeof body.signature !== 'string' ||
    !isSignature(body.signature) ||
    typeof body.transaction !== 'string'
  ) {
    throw new TypeError('sidecar sign response is malformed');
  }
  const returned = decodeWireTransaction(decodeBase64(body.transaction, 'signed transaction'));
  if (Buffer.compare(returned.messageBytes, sent.messageBytes) !== 0) {
    throw new Error('the sidecar returned a different message than the one sent');
  }
  const before = new Map(Object.entries(sent.signatures));
  const after = new Map(Object.entries(returned.signatures));
  if (before.size !== after.size) throw new Error('the sidecar changed the number of signatures');
  for (const [address, original] of before) {
    if (address === signer) continue;
    const now = after.get(address) ?? null;
    if (original === null ? now !== null : now === null || Buffer.compare(original, now) !== 0) {
      throw new Error(`the sidecar changed the signature slot of ${address}`);
    }
  }
  const signature = returned.signatures[signer];
  if (!signature || getBase58Decoder().decode(signature) !== body.signature) {
    throw new Error('the returned transaction does not carry the reported signature');
  }
  const valid = await verifySignature(
    await getPublicKeyFromAddress(signer),
    signature,
    returned.messageBytes,
  );
  if (!valid) throw new Error(`the signature is not a valid signature by ${signer}`);
  return { signer, signature: body.signature, signedTransaction: body.transaction };
}
