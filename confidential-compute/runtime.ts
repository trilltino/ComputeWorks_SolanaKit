// Public sidecar status, identity and restricted signing primitives. These need a running official
// sidecar on this host; operator routes remain isolated in enrollment.ts.
export {
  createSidecarClient,
  getSidecarStatus,
  verifySidecarIdentity,
  DEFAULT_SIDECAR_URL,
} from './sidecar.ts';
export { requestAttestedSignature } from './signing.ts';
