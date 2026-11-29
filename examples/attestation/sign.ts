// BLOCKED, deliberately. Not simulated.
//
// The official sidecar (solana-foundation/confidential-compute, Apache-2.0) keeps
// the attested Ed25519 key inside an AMD SEV-SNP / AWS Nitro / Intel TDX guest.
// Its POST /v1/sign signs only screened Solana transactions addressed to the
// verifier or an allow-listed consumer program; it has no arbitrary-message
// signing. Running it needs that hardware and a live on-chain registration.
// Implement this inside your enclave once you have both, then emit
// { message, signature (base64), signer (base58) } for verify.ts.
console.error('Attested signing unavailable: needs a confidential VM running the official sidecar, whose /v1/sign signs screened transactions only. See README.md.');
process.exitCode = 1;
