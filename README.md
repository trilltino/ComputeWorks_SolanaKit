# ComputeWorks SolanaKit

Minimal starter for [ComputeWorks](https://luma.com/g8mm8h5v) Track 3: Verifiable AI Agents. **Development preview.** The attestation *verifier* is implemented; attested *signing* is not, because it needs a confidential VM. This is not a complete track solution.

## Track

The official brief: "Let an agent use credentials and tools, and publish a proof that it never left the harness." Build either an agent that calls only the tools its harness allows and signs each call from inside that sandbox, or a checker that rejects any action the harness did not permit. The demo must show "the allowed tool call completing, the escape failing, and a record anyone can check", using Solana confidential compute. Submissions are a repo with a README and a 5-minute live demo; see the [event page](https://luma.com/g8mm8h5v) for the schedule.

What this starter covers:

| Demo requirement | Covered here |
|---|---|
| Allowed tool call completes | Partly. `examples/tool-calling/` makes one permitted read-only call. |
| Escape fails | No. You build the sandbox and the escape attempt; argument validation is not a sandbox. |
| A record anyone can check | Half. `verify.ts` checks a signer's on-chain record; `sign.ts` cannot produce evidence without a confidential VM. |

The event runs with Google Cloud. Upstream records Google Cloud Confidential Space signers as platform 3, which this verifier rejects. Confirm which platform your confidential VM registers as before you rely on `verify.ts`.

## Structure

- `examples/tool-calling/`: a model requests one read-only devnet wallet balance lookup using Solana Kit.
- `examples/attestation/verify.ts`: independent verifier for a Solana Confidential Compute Mode A signer (implemented; an end-to-end run still needs a fresh attested signature).
- `examples/attestation/sign.ts`: blocked on purpose; exits 1.
- `tests/`: offline argument validation and fail-closed checks.

The examples are independent. No agent framework, payment infrastructure, cloud provider, wallet private keys, frontend or prebuilt security harness.

## Start

Node.js 22.16 or later and npm are required. The tool example also needs an API key and model with function calling enabled. No funded wallet is required.

```sh
npm install
npm run typecheck
npm test
```

Copy `.env.example` to `.env`, set `OPENAI_API_KEY` and `OPENAI_MODEL`, then run:

```sh
npm run example:tools -- "What is the devnet balance of 11111111111111111111111111111111?"
```

The model receives the question and requests the registered `get_balance` tool. The local process validates arguments and uses `@solana/kit` to fetch the balance. It prints the actual RPC result before returning it to the model. Model inference and RPC calls require network access and may incur provider charges. The model's prose is not an independently verified result.

## Confidential compute

The SDK is public: [solana-foundation/confidential-compute](https://github.com/solana-foundation/confidential-compute) (Apache-2.0, "not audited, not for production", devnet only). A confidential VM (AMD SEV-SNP, AWS Nitro or Intel TDX) generates an Ed25519 workload key; the on-chain verifier program checks the hardware report and records the key, platform and workload measurement in a PDA (`attested_signer_v2`).

**Verify (works anywhere, no private key):**

```sh
export EXPECTED_PLATFORM=amd-sev-snp   # or aws-nitro, intel-tdx
export EXPECTED_MEASUREMENT=<96 hex chars>   # from a build you trust, not from the evidence
npm run example:verify -- evidence.json
```

`evidence.json` is a minimal example format: `{"message": "<utf8>", "signature": "<base64>", "signer": "<base58>"}`. The verifier checks the Ed25519 signature over the exact message bytes, then reads the signer's PDA on devnet and requires: owner is the pinned verifier program (`EKfHCT…ZZZh`, override with `VERIFIER_PROGRAM_ID`), discriminator and signer match, platform and measurement equal your pinned values, and neither the slot nor the unix expiry has passed. The hardware report is not re-checked here; the on-chain program did that at registration. A governance revocation (upstream sets the expiry slot to 0) fails the slot check; no other revocation state is read. The record layout matches upstream's Rust `AttestedSigner` and was parsed against live devnet records (see Validation status).

Upstream also registers GCP Confidential Space (3) and NVIDIA GPU (4) signers. This verifier cannot be pinned to those platforms, so it rejects them.

**Sign (blocked):** `npm run example:sign` exits 1. Upstream's sidecar holds the key inside the enclave, and its `POST /v1/sign` signs only screened Solana transactions for the verifier or an allow-listed consumer program; it does not sign arbitrary messages. Producing real evidence needs a confidential VM, the sidecar, a live registration and a consumer program of your own. There is no local-key fallback labelled as attestation.

Upstream's TypeScript package `@solana/confidential-compute` (0.1.0) is not on npm and targets `@solana/web3.js` 3, so this starter does not depend on it. [Confidential Chat](https://solana.com/developers/templates/confidential-chat) documents browser verification with Tinfoil; it is not this verifier.

## What builders implement

Participants design their own security boundary, tool policies, credential isolation, execution evidence, verification logic and adversarial demonstration. A verifier-focused project need not build a full agent framework.

Potential projects: restricted DeFi agent, confidential API gateway, permissioned MCP server, independent execution checker.

A tool allowlist in an ordinary host process is not a sandbox. A valid message signature and hardware attestation do not establish that an agent followed a policy, that unapproved code could not access credentials, or that every relevant action was recorded. Participants must state and test those assumptions. Keep sensitive information out of public proofs.

## Resources

- [Solana Confidential Compute](https://solana.ai/confidential-compute)
- [Solana Kit](https://github.com/anza-xyz/kit) — RPC and transactions
- [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) — optional blockchain actions
- [Solana MCP](https://mcp.solana.com) — documentation tooling
- [Solana Developer Skills](https://github.com/solana-foundation/solana-dev-skill)
- [Solana AI](https://solana.ai/)

## Validation status

Checked on Node 22 with pinned dependencies (`@solana/kit` 6.3.0, `openai` 7.65.0, `typescript` 5.9.3): clean `npm ci`, `npm run typecheck`, `npm test` (8 offline tests). The tests use synthetic bytes and a local key; they exercise the checker logic only.

Live checks on 2026-11-29: devnet `getBalance` through `@solana/kit` succeeded, and the pinned verifier program is deployed and executable on devnet. Its four 154-byte records parsed with this layout, and their addresses matched the `attested_signer_v2` PDA seeds. All four were NVIDIA GPU records and had already expired, so the full `example:verify` path, which needs a fresh signature from an attested key, has not run end to end.

Not tested: model inference (no API key was configured) and any real attested signing. Do not advertise this as a completed confidential compute starter.

MIT; see LICENSE. The attestation layout and program IDs are derived from Apache-2.0 upstream documentation and source (solana-foundation/confidential-compute).
