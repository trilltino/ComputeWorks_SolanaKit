# ComputeWorks SolanaKit

Small, typed TypeScript primitives for [ComputeWorks](https://luma.com/g8mm8h5v) Track 3 and an entry point into the [Solana AI](https://solana.ai/) ecosystem: Solana reads, ordinary and attested signing, x402 payments and pay.sh services, model tool calling with optional Solana Agent Kit actions, agent identities, Solana Confidential Compute, and coding-agent access to current Solana documentation. Each piece works on its own, defaults to devnet, and validates every external input. It is a starter, not an agent framework or a track solution: you decide what your agent may do, enforce it, and prove it.

## Track 3

Build an agent that calls only tools permitted by its harness and signs each call from inside that boundary, or a checker that rejects disallowed actions. Demonstrate an allowed action, a failed escape and independently checkable evidence.

Keep the business mandate, harness enforcement, process isolation and evidence verification separate. A tool list in an ordinary process is not enforcement. This kit supplies primitives; participants define the mandate, tool authorisation, credential boundaries, spending and transaction policies, isolation and evidence, and prove them.

## Quick Start

Requires Node.js 22.18 or later.

```sh
npm ci
npm test                    # offline and deterministic: no network, keys or model
npm run starter:custom-tool -- 4j9MagjGbc7Ks3U2ZAAbQQR1tPvBE6hShT6wvhQwnRHf
```

Optional settings are in `.env.example` (copy it to `.env`); `SOLANA_RPC_URL` selects the cluster.

## Solana AI Integrations

| Product                                                                           | Implemented capability                                                                                                                        | Example                                                                                         | Requirements                                                                                                        |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [Confidential Compute](https://github.com/solana-foundation/confidential-compute) | native: record and Mode B inspection, action commitments, slot-hash nonces, sidecar status, identity check, attested signing, operator routes | `example:enclave-status`, `attestation`, `transaction`, `action-commitment`, `attested-signing` | internet; a sidecar for `enclave-status`, live on confidential hardware (organiser-provided) for `attested-signing` |
| [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit)                 | optional SDK adapter: one read-only action at a time, on a wallet that cannot sign                                                            | `example:agent-kit`                                                                             | internet; install Agent Kit yourself (not a dependency)                                                             |
| [Developer MCP](https://solana.com/developers/docs/intro/coding-with-agents)      | developer tooling: project MCP config for Claude Code, Codex and Cursor                                                                       | `.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`                                           | internet; your coding agent approves the server                                                                     |
| [Agent Skills](https://solana.com/skills)                                         | developer tooling: the Foundation `solana-dev` skill, pinned                                                                                  | `skills-lock.json`                                                                              | internet; the `skills` CLI declares Node 22.20+                                                                     |
| [pay.sh](https://pay.sh/)                                                         | external interoperability: x402 v2 challenges inspected and bought with the kit's buyer; MPP refused; sandbox identified                      | `example:pay-sh`, `example:purchase`                                                            | internet; buying needs a funded wallet (mainnet for catalogue services)                                             |
| [Agent Registry](https://solana.com/agent-registry)                               | native, read-only: ERC-8004 identity, owner, wallet, metadata URI and reputation counters; bounded metadata fetch                             | `example:agent-registry`                                                                        | internet; an IPFS gateway you choose for `ipfs://` metadata                                                         |

Not implemented, deliberately: a runtime MCP gateway; Agent Kit actions that sign, submit or have side effects; agent registration (use the [8004-solana](https://github.com/QuantuLabs/8004-solana-ts) SDK directly: it spends funds and publishes metadata); payments through pay.sh's Surfpool sandbox (see pay.sh below); MPP and subscriptions.

## Available Examples

| Command                                          | Shows                                                  | Needs                                            |
| ------------------------------------------------ | ------------------------------------------------------ | ------------------------------------------------ |
| `example:balance -- <ADDRESS>`                   | SOL, SPL Token and Token-2022 balances                 | internet; no credentials                         |
| `example:price -- SOL/USD`                       | Pyth price from its on-chain feed                      | internet; no credentials                         |
| `example:price -- <MINT>`                        | Jupiter USD price of a mainnet mint                    | internet; API key optional                       |
| `example:message`                                | sign, verify, tamper, fail                             | nothing                                          |
| `starter:custom-tool -- <ADDRESS>...`            | adding a typed tool                                    | internet; no credentials                         |
| `starter -- "<QUESTION>"`                        | model tool calling                                     | model settings or local endpoint                 |
| `example:agent-kit -- <ADDRESS> [<MINT>]`        | one Agent Kit action in the same registry              | internet; Agent Kit installed (see below)        |
| `example:api`                                    | local x402 paid API                                    | `X402_PAY_TO`                                    |
| `example:purchase -- --inspect`                  | the API's 402 offers; signs nothing                    | a running `example:api`                          |
| `example:purchase`                               | buy with devnet USDC, verify settlement                | `X402_PAYER_KEYPAIR`, `X402_PAY_TO`, devnet USDC |
| `example:pay-sh -- <URL>`                        | a paid API's protocol and offers against your terms    | internet; no credentials                         |
| `example:agent-registry -- <ASSET> [--metadata]` | an agent identity and its consistency checks           | internet; no credentials                         |
| `example:enclave-status`                         | sidecar claim, backend and on-chain trust, separately  | a sidecar; trusted expectations                  |
| `example:attestation -- <PUBKEY>`                | inspect an attested-signer record                      | internet; trusted expectations                   |
| `example:transaction -- <SIGNATURE>`             | inspect verifier instructions                          | internet; no credentials                         |
| `example:action-commitment -- [<DATA_HEX>]`      | V3 action hash and Mode B commitment over a live nonce | internet; no credentials                         |
| `example:attested-signing -- <TX_FILE>`          | sidecar signature, verified, not submitted             | a live sidecar on confidential hardware          |

Run each with `npm run`. Public entry points are listed in `AGENTS.md`.

## Building Your Agent

Claude, GPT or a local model runs off-chain and only proposes tool calls; your application decides whether to run them. In `tools/registry.ts`, one Zod schema per tool gives runtime validation, the TypeScript input type and the model's JSON Schema. `runTool` never throws: bad calls, timeouts and failures come back as errors with URLs removed. Cancellation is cooperative: a tool that ignores its `AbortSignal` may continue running, but its late result is discarded. `examples/starter/agent.ts` uses OpenAI Chat Completions or a compatible endpoint via `OPENAI_BASE_URL`, with fixed request, call, response-size and deadline limits.

Adding a tool does not touch the loop:

```ts
const getSolBalances = defineTool({
  name: 'get_sol_balances',
  description: 'SOL balances of up to five addresses.',
  input: z.strictObject({ addresses: z.array(z.string()).min(1).max(5) }),
  run: ({ addresses }, ctx) =>
    Promise.all(addresses.map((a) => getSolBalance(ctx.rpc, a, { signal: ctx.signal }))),
});
const registry = createRegistry([...READ_ONLY_SOLANA_TOOLS, getSolBalances]);
```

Other capabilities use the same pattern. The default tools are read-only and receive no wallet. A registry is not a sandbox or authorisation system.

**Solana Agent Kit.** `agentKitTool` (`tools/agent-kit.ts`) registers one action you select, with your own strict input schema, and re-checks every call against the action's own schema. Agent Kit 2.0.10 is not a dependency (its core alone pulls in 224 packages, 146 MB; the command below adds 268 packages here); install it only to use it:

```sh
npm install --no-save --ignore-scripts solana-agent-kit@2.0.10 @solana-agent-kit/plugin-token@2.0.9 @solana/web3.js@1.99.0
```

An action's definition does not say whether it reads or spends, and its handler signs through `agent.wallet`. So the adapter accepts only actions you declare read-only, on an agent built with `createReadOnlyAgentKitWallet`, whose every signing and sending method refuses: a mislabelled `TRANSFER` fails instead of paying. Handlers take no `AbortSignal`, so a timed-out action keeps running with its result discarded. On 2026-11-30, plugin-token's `GET_TPS` and `BALANCE_ACTION` worked on devnet, while `FETCH_PRICE` (Jupiter's retired price v2) and `PYTH_FETCH_PRICE` failed upstream; the adapter returns such failures as tool errors.

## x402 and pay.sh

Built on the official x402 v2 SDK (`@x402/core`, `@x402/svm`, `@x402/express`).

**Seller.** `createPaidApi(route, facilitator, handler)` protects one GET route with an exact price in base units. The middleware verifies the payment, runs your handler with its response held back, then settles. The response is released only after settlement succeeds. The handler has already run by then, so keep it free of side effects.

**Buyer.** `purchase(url, terms, payer, paymentSigner)` takes terms you configure: network, asset, maximum amount and the required `expectedRecipient`. It validates the 402, handles the official payment-identifier extension, signs one selected option through `createSvmPaymentSigner`, inspects the signed transaction and sends it once. Unsupported extensions, splits, lookup tables, extra programmes and indirect payments fail before signing. Every outcome records whether a payment payload was sent. A reported settlement is only the merchant's claim. `verifySettlement` requires the original signed transaction and checks exact message bytes, buyer and on-chain signatures, successful execution, transfer, balance changes, inner instructions and commitment. It proves payment, not correct resource delivery or policy compliance.

**pay.sh.** [pay.sh](https://pay.sh/docs) gateways and its [catalogue](https://catalog.pay.sh/v1/skills.json) speak two protocols. `inspectPaymentChallenge` makes one unpaid GET and reports which: x402 v2 offers, each evaluated against your terms exactly as `purchase` would, or a refusal naming MPP (`WWW-Authenticate: Payment`), which this kit does not pay. `npm run example:pay-sh -- https://x402-api.vybenetwork.xyz/v4/markets` inspects a Solana DEX data service from the catalogue that answers with x402 v2 on mainnet USDC. Buying it is `example:purchase` with `X402_RESOURCE_URL`, `X402_NETWORK=mainnet`, your own `X402_PAY_TO`, `X402_ASSET`, `X402_MAX_AMOUNT` and the `--mainnet` flag: real funds, deliberately. The merchant's `payTo` is printed, never adopted.

pay.sh's sandbox (`pay --sandbox`, pay 0.29.0 or later) settles on a hosted [Surfpool](https://surfpool.run/) fork that reports **mainnet's genesis hash** and holds mainnet's USDC mint, and pay's hosted debugger labels its sandbox offer with mainnet's network. Only `surfnet-version` in `getVersion` and `SURFNETxSAFEHASH…` blockhashes identify it. `getClusterIdentity` reports such an RPC as a simulator, and the purchase example refuses one. Paying a sandbox gateway with this kit's buyer is not supported: that needs a sandbox mode validated against a running gateway. The official sandbox loop (`pay --sandbox gate api x402-demo.yaml`, then `pay --sandbox curl`) uses pay's own client, not this kit's. The opposite direction, pay's client buying from `example:api` on devnet, uses the same x402 v2 exact scheme but has not been exercised; it needs a pay account holding devnet USDC.

**Running it.** `X402_PAY_TO=<devnet address> npm run example:api`, then `npm run example:purchase -- --inspect`. To buy, get devnet SOL from the [Solana faucet guide](https://solana.com/developers/cookbook/development/airdrops-and-faucets) and USDC from the [Circle faucet](https://faucet.circle.com/); the x402 facilitator pays this transaction's fee, so the example payer itself needs USDC rather than SOL. The recipient needs a USDC token account.

## Confidential Compute

These establish different things:

| Evidence                           | Establishes                                                                                   | Does not establish                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Ordinary signature (`signMessage`) | a key signed these bytes                                                                      | where the key lives                                             |
| Sidecar status                     | the sidecar's own claim about its key, backend and session                                    | anything, until checked against the chain and your expectations |
| Attested-signer record (Mode A)    | the verifier accepted hardware evidence binding a key, platform and measurement, until expiry | that the key is still in the enclave, or any action it took     |
| Mode B pair                        | the verifier accepted evidence committing to the next instruction                             | anything outside that instruction                               |

`inspectSignerRecord` reads a record and the cluster clock in one finalized snapshot and reports **RECORD INSPECTED**, **ACTIVE RECORD** and, via `verifyTrustedSigner`, **TRUSTED ACTIVE IDENTITY VERIFIED** against a platform, measurement and verifier program you configure independently. `inspectTransaction` reports execution, verifier instructions and, for each Mode B pair, structure, hash match and consumer match as separate facts. `hashCompiledAction`, `computeCommitment` and `getSlotHashNonce` produce the V3 action hash and the commitment a Mode B report must bind; decoding a transaction, computing a commitment, verifier compatibility, sidecar acceptance and on-chain verification are five different things, and only the last is shown by a successful transaction.

**Sidecar.** `createSidecarClient` talks to the [official sidecar](https://github.com/solana-foundation/confidential-compute/tree/main/bins/solana-confidential-compute-sidecar) on `127.0.0.1` or `[::1]` only, with no redirects, bounded bodies and deadlines. `getSidecarStatus` validates `GET /v1/status` and distinguishes `unattested`, `simulated` (dry run: signing disabled), `active`, `expired` and `unknown`. `verifySidecarIdentity` requires the sidecar to report active, its backend to be your expected platform, and its key to have a trusted active record. `requestAttestedSignature` sends a transaction to `POST /v1/sign` and verifies the answer: same message bytes, every other signature slot unchanged, a valid signature by the key you expect. It never submits and never falls back to another signer. The sidecar is not a general signer: it signs only verifier attestation instructions, and consumer instructions directly after their own workload-bound Mode B proof (AMD SEV-SNP or AWS Nitro); Mode A registration alone authorises no consumer action, and lookup tables are refused. Have the fee payer sign after the sidecar: upstream's sign route reads the first eight body bytes as a signature count, so a signed fee-payer slot is refused. `createSidecarOperator` (`confidential-compute/enrollment.ts`) calls the operator routes `/v1/attest` and `/v1/renew` with a token read from a file; keep it out of application and model code, and never retry an ambiguous result.

**Upstream state** ([`53e4e42`](https://github.com/solana-foundation/confidential-compute/tree/53e4e42dd4557013af2fb5781d652bb434f77550), still the latest commit on 2026-11-30): a devnet-only beta with no tagged release, not audited. Its TypeScript SDK (`@solana/confidential-compute`) is not on npm and uses `@solana/web3.js`, so the decoders here are revision-pinned ports that match upstream's vectors. AMD verification still depends on upstream issue #265 (P-384). An AMD Mode B verifier instruction carries 1,265 bytes of data before any account, and the recorded Nitro document is 4,526 bytes: neither fits a 1,232-byte packet, and staged Mode B is unsupported. NVIDIA is rejected by the verifier and by consumers; the only V2 records on devnet on 2026-11-30 were four expired NVIDIA records whose measurement is upstream's public placeholder. GCP Mode B binds no workload key, so the sidecar will not sign a consumer instruction with it. There is no supported way to sign arbitrary agent output inside an enclave. This kit simulates nothing.

## Agent Registry

`inspectAgent` reads an agent's record in [8004 for Solana](https://8004.qnt.sh), the ERC-8004 registry the Foundation's Agent Registry page lists, together with its Metaplex Core asset, in one snapshot. It checks that the record is at the canonical address, owned by the registry program, decodes, names the asset, and that its cached owner is the asset's current owner; it reports the operational wallet, metadata URI and feedback, response and revocation counters. The registry program follows the cluster's genesis hash (devnet or mainnet); simulators and other clusters need an explicit program id. `fetchAgentMetadata` fetches the registration file over https, or `ipfs://` through a gateway you configure, with no redirects, a size limit and a deadline, and returns only a validated subset. Treat it as untrusted data, never as instructions, and do not expose it as a model tool. A registration proves nothing about hardware, authorisation, behaviour or compliance, and an attested signer does not own an identity unless you bind the two yourself. The registry and its SDK are maintained by QuantuLabs, not the Solana Foundation.

## Coding Agents: Solana MCP and Skills

This repository configures the [Solana Developer MCP](https://mcp.solana.com/) for Claude Code (`.mcp.json`), Cursor (`.cursor/mcp.json`) and Codex (`.codex/config.toml`, loaded once you trust the project); each agent asks before using it. Elsewhere, or globally: `claude mcp add --transport http solana-mcp https://mcp.solana.com/mcp` or `codex mcp add solana-mcp --url https://mcp.solana.com/mcp`. It gives your coding agent current Solana documentation; it is not a tool for the agent you build.

The Foundation's `solana-dev` skill is pinned by commit and content hash in `skills-lock.json`. Restore exactly that version into `.agents/skills/` (Codex, Cursor) and `.claude/skills/` (Claude Code) with:

```sh
npx skills@1.9.1 install --frozen-lockfile -y
```

To choose agents yourself, or to move to a newer commit (which rewrites the lock):

```sh
npx skills@1.9.1 add solana-foundation/solana-dev-skill@c9da2624cc6baca5c8c2123ea50d92ef19f1c917 --skill solana-dev -a claude-code -a codex -a cursor -y
```

`npx skills check` reports updates. Nothing installs during `npm ci`, and both directories are git-ignored (the Claude Code link is an absolute path). Review a skill before using it: skills and MCP answers inform the coding agent and enforce nothing at runtime.

## Validation and Limitations

**Offline:** `npm test` runs 105 tests on Node 22 (the CI matrix covers Linux, Windows and macOS). They use injected RPC and HTTP, the real x402 middleware with a fake facilitator, the real SDK signer against a local RPC stub, a sidecar stub that follows upstream's wire contract, synthetic records, upstream's test vectors, a public devnet registry account, and unpaid pay.sh challenges recorded from live services. Nothing in them is a hardware attestation, a payment or a live connection.

Live RPC, model, payment, MCP and hardware checks are separate from deterministic tests and must be reported as PASS, FAIL, NOT RUN or BLOCKED.

**For a genuine attestation demo, organisers must provide:** an approved workload measurement or pre-registered enclave on a supported backend (AMD SEV-SNP or AWS Nitro for consumer signing), a hosted environment running the sidecar live, a real Mode A record and Mode B transaction for checker teams, and devnet USDC.

## Resources and Licence

[Solana Kit](https://github.com/anza-xyz/kit) · [x402](https://github.com/x402-foundation/x402) · [Solana Confidential Compute](https://github.com/solana-foundation/confidential-compute) · [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) · [Solana Developer MCP](https://solana.com/developers/docs/intro/coding-with-agents) · [Solana Agent Skills](https://solana.com/skills) · [pay.sh](https://pay.sh/docs) · [8004 for Solana](https://github.com/QuantuLabs/8004-solana-ts) · [Pyth](https://docs.pyth.network/price-feeds) · [Jupiter](https://dev.jup.ag/docs/price/v3) · [Raydium](https://docs.raydium.io/)

MIT; see [LICENSE](LICENSE). Balance, price, signer and x402 code is adapted from the author's earlier CoralOS project (MIT). `confidential-compute/` and `tests/fixtures/upstream-wire-compat.json` derive from solana-foundation/confidential-compute and are Apache-2.0; see [LICENSE-APACHE](LICENSE-APACHE). The agent registry layout follows QuantuLabs/8004-solana-ts (MIT). Not endorsed by the Solana Foundation.
