# Repository instructions

Keep this starter deliberately small. Two independent examples, one npm package, one human-facing README. Do not add a harness, policy engine, receipt protocol, credential broker, payment layer, frontend, provider abstraction or cloud-specific deployment.

Use the official Solana Kit API for devnet RPC. Replace the blocked attestation commands only after obtaining and validating the official confidential compute SDK and its actual trust anchors. Never simulate hardware attestation or infer confinement from a valid signature. Do not connect the examples into a complete Track 3 solution.

Run `npm test` and, after installing dependencies, `npm run typecheck`. Explicitly distinguish offline tests from live model, RPC and hardware-attestation checks. Do not publish, deploy, or overwrite repository history without authorisation.
