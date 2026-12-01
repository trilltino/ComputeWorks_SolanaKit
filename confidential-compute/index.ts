// Public confidential-compute inspection, commitment, nonce and sidecar primitives.
// Nothing here creates evidence; operator routes remain isolated in enrollment.ts.
export {
  inspectSignerRecord,
  inspectSignerSnapshot,
  verifyTrustedSigner,
  PLATFORMS,
  VERIFIER_PROGRAM_ID,
  type TrustExpectation,
} from './accounts.ts';
export { computeCommitment, hashCompiledAction } from './action-hash.ts';
export { getSlotHashNonce, MAX_NONCE_AGE_SLOTS } from './nonce.ts';
export {
  createSidecarClient,
  getSidecarStatus,
  verifySidecarIdentity,
  DEFAULT_SIDECAR_URL,
} from './sidecar.ts';
export { requestAttestedSignature } from './signing.ts';
export { inspectMessage, inspectTransaction, AMD_MODE_B_INSTRUCTION_DATA_SIZE } from './transactions.ts';
