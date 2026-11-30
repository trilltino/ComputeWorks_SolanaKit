# Repository instructions

Keep this starter small: one npm package, one human-facing README, independent examples over small primitives in `src/`. Small, independent payment, signing, oracle and API examples are in scope. Do not add a complete harness, policy engine, receipt or evidence protocol, credential broker, budget enforcement, frontend, provider abstraction, agent framework, monorepo, docs directory or cloud-specific deployment, and do not connect the primitives into a complete Track 3 solution.

Use the official SDKs: Solana Kit for RPC and transactions, the `@x402/*` packages for x402. Keep amounts as exact integers. Validate every external input at runtime. Never simulate hardware attestation, export workload keys, add an unrestricted signing endpoint, or infer confinement or policy compliance from a valid signature. Treat a record as trusted only against expectations from outside the evidence. Re-check the attestation layout against upstream before changing it, and cite the upstream revision.

Examples and other code import the public entry points (`src/solana/index.ts`, `src/x402/client.ts`, `src/x402/server.ts`, `src/attestation/index.ts`); `src/` never imports from `examples/`. Keep code legible: one statement per line, braces on multi-line blocks, no dead code or unused exports. Format with `npm run format` (Prettier, pinned in `package.json`).

Run `npm test` and `npm run typecheck`. Tests must stay offline and deterministic; report live RPC, model, payment and hardware checks separately as PASS, FAIL, NOT RUN or BLOCKED. Never spend funds, publish, deploy or rewrite history without authorisation.
