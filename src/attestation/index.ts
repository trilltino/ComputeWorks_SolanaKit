// Public confidential compute inspection primitives. Nothing here creates or simulates attestation evidence.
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
export {
  decodeVerifierInstruction,
  inspectMessage,
  inspectTransaction,
  type MessageInspection,
  type ModeBPair,
  type TransactionInspection,
  type VerifierInstruction,
} from './transactions.ts';
