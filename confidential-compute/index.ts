// Public Solana Confidential Compute primitives: record and transaction inspection, Mode B action
// commitments, slot-hash nonces, and a client for the official sidecar. Nothing here creates or
// simulates attestation evidence. Operator routes are a separate entry point: enrollment.ts.
export {
  decodeAttestedSigner,
  inspectSignerRecord,
  inspectSignerSnapshot,
  signerRecordAddress,
  verifyTrustedSigner,
  PLATFORMS,
  TRUSTED_PLATFORMS,
  VERIFIER_PROGRAM_ID,
  type AttestedSigner,
  type Check,
  type SignerInspection,
  type SignerSnapshot,
  type TrustExpectation,
} from './accounts.ts';
export {
  computeCommitment,
  hashAction,
  hashCompiledAction,
  ACTION_COMMITMENT_DOMAIN,
  type ActionAccount,
} from './action-hash.ts';
export { getSlotHashNonce, MAX_NONCE_AGE_SLOTS, type SlotHashNonce } from './nonce.ts';
export {
  createSidecarClient,
  getSidecarStatus,
  parseSidecarStatus,
  verifySidecarIdentity,
  DEFAULT_SIDECAR_URL,
  SidecarHttpError,
  type EnclaveMode,
  type SidecarAttestationStatus,
  type SidecarClient,
  type SidecarIdentity,
  type SidecarStatus,
} from './sidecar.ts';
export { requestAttestedSignature, type AttestedSignature } from './signing.ts';
export {
  decodeVerifierInstruction,
  inspectMessage,
  inspectTransaction,
  AMD_MODE_B_INSTRUCTION_DATA_SIZE,
  type MessageInspection,
  type ModeBPair,
  type TransactionInspection,
  type VerifierInstruction,
} from './transactions.ts';
