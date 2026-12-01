// Public confidential-compute inspection, commitment and nonce primitives. They need RPC or saved
// data, not a sidecar. Nothing here creates evidence. The sidecar client is a separate entry point:
// runtime.ts.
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
export { inspectMessage, inspectTransaction } from './transactions.ts';
