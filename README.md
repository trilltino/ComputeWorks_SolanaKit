# ComputeWorks SolanaKit

Small, typed TypeScript primitives for [ComputeWorks](https://luma.com/g8mm8h5v) Track 3: Solana reads, ordinary signing, x402 payments, model tool calling, and inspection of Solana Confidential Compute records and transactions. Each piece works on its own, defaults to devnet, and validates every external input. It is a starter, not an agent framework or a track solution: you decide what your agent may do, enforce it, and prove it.

## Track 3

Build an agent that calls only tools permitted by its harness and signs each call from inside that boundary, or a checker that rejects disallowed actions. Demonstrate an allowed action, a failed escape and independently checkable evidence.

Keep the business mandate, harness enforcement, process isolation and evidence verification separate. A tool list in an ordinary process is not enforcement. This kit supplies primitives; participants define, enforce and prove the boundary.

## Quick Start

Requires Node.js 22.18 or later.

```sh
npm ci
npm run format:check
npm run typecheck
npm test                    # offline and deterministic: no network, keys or model
npm run example:balance -- 4j9MagjGbc7Ks3U2ZAAbQQR1tPvBE6hShT6wvhQwnRHf
```

Optional settings are in `.env.example` (copy it to `.env`); `SOLANA_RPC_URL` selects the cluster.

## Available Examples

| Command                               | Shows                                  | Needs                               |
| ------------------------------------- | -------------------------------------- | ----------------------------------- |
| `example:balance -- <ADDRESS>`        | SOL, SPL Token and Token-2022 balances | internet; no credentials            |
| `example:price -- SOL/USD`            | Pyth price from its on-chain feed      | internet; no credentials            |
| `example:price -- <MINT>`             | Jupiter USD price of a mainnet mint    | internet; API key optional          |
| `example:message`                     | sign, verify, tamper, fail             | nothing                             |
| `starter:custom-tool -- <ADDRESS>...` | adding a typed tool                    | internet; no credentials            |
| `starter -- "<QUESTION>"`             | model tool calling                     | model settings or local endpoint    |
| `example:api`                         | local x402 paid API                    | `X402_PAY_TO`                       |
| `example:purchase -- --inspect`       | the API's 402 terms; signs nothing     | a running `example:api`             |
| `example:purchase`                    | buy with devnet USDC                   | `X402_PAYER_KEYPAIR`, `X402_PAY_TO` |
| `example:attestation -- <PUBKEY>`     | inspect an attested-signer record      | internet; trusted expectations      |
| `example:transaction -- <SIGNATURE>`  | inspect verifier instructions          | internet; no credentials            |

Run each with `npm run`. Public entry points are `solana/index.ts`, `tools/index.ts`, `tools/solana.ts`, `x402/client.ts`, `x402/server.ts` and `attestation/index.ts`.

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

## x402

Built on the official x402 v2 SDK (`@x402/core`, `@x402/svm`, `@x402/express`).

**Seller.** `createPaidApi(route, facilitator, handler)` protects one GET route with an exact price in base units. The middleware verifies the payment, runs your handler with its response held back, then settles. The response is released only after settlement succeeds. The handler has already run by then, so keep it free of side effects.

**Buyer.** `purchase(url, terms, payer, paymentSigner)` takes terms you configure: network, asset, maximum amount and the required `expectedRecipient`. It validates the 402, handles the official payment-identifier extension, signs one selected option through `createSvmPaymentSigner`, inspects the signed transaction and sends it once. Unsupported extensions, splits, lookup tables, extra programmes and indirect payments fail before signing. Every outcome records whether a payment payload was sent. A reported settlement is only the merchant's claim. `verifySettlement` requires the original signed transaction and checks exact message bytes, buyer and on-chain signatures, successful execution, transfer, balance changes, inner instructions and commitment. It proves payment, not correct resource delivery or policy compliance.

**Running it.** `X402_PAY_TO=<devnet address> npm run example:api`, then `npm run example:purchase -- --inspect`. To buy, get devnet SOL from the [Solana faucet guide](https://solana.com/developers/cookbook/development/airdrops-and-faucets) and USDC from the [Circle faucet](https://faucet.circle.com/); the x402 facilitator pays this transaction's fee, so the example payer itself needs USDC rather than SOL. The recipient needs a devnet USDC token account. Mainnet requires `allowMainnet: true`.

## Confidential Compute

These establish different things:

| Evidence                           | Establishes                                                                                   | Does not establish                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Ordinary signature (`signMessage`) | a key signed these bytes                                                                      | where the key lives                                         |
| Attested-signer record (Mode A)    | the verifier accepted hardware evidence binding a key, platform and measurement, until expiry | that the key is still in the enclave, or any action it took |
| Mode B pair                        | the verifier accepted evidence committing to the next instruction                             | anything outside that instruction                           |

`inspectSignerRecord` reads a record and the cluster clock in one finalized snapshot and reports three results: **RECORD INSPECTED** (structurally sound), **ACTIVE RECORD** (not revoked or expired), and, via `verifyTrustedSigner`, **TRUSTED ACTIVE IDENTITY VERIFIED** against a platform, measurement and verifier program that you configure independently. `inspectTransaction` reports execution, verifier instructions and, for each Mode B pair, structure, hash match and consumer match as separate facts. Mode B hashing supports legacy, v0 and v1 messages, but follows upstream in refusing unresolved lookup tables. The decoders are ported from [solana-foundation/confidential-compute](https://github.com/solana-foundation/confidential-compute) at `53e4e42` (its TypeScript SDK is not on npm) and match upstream's test vectors.

**Not available:** a supported way to sign arbitrary agent output inside an enclave. Upstream's sidecar signs only screened Solana transactions. This kit simulates nothing.

## Validation and Limitations

**Offline:** `npm test` runs 69 tests on Node 22 (the CI matrix covers Linux, Windows and macOS). They use injected RPC and HTTP, the real x402 middleware with a fake facilitator, the real SDK signer against a local RPC stub, synthetic records, and upstream's test vectors. Nothing in them is a hardware attestation.

Live RPC, model, payment and hardware checks are separate from deterministic tests and must be reported as PASS, FAIL, NOT RUN or BLOCKED.

**For a genuine attestation demo, organisers must provide:** an approved workload measurement or pre-registered enclave, a hosted environment or supported way to sign output, a real Mode A record and Mode B transaction for checker teams, and devnet USDC. Upstream is a devnet beta: AMD verification is blocked by upstream issue #265, an AMD Mode B transaction exceeds the packet size limit, and NVIDIA records are rejected by consumers.

## Resources and Licence

[Solana Kit](https://github.com/anza-xyz/kit) · [x402](https://github.com/x402-foundation/x402) · [Solana Confidential Compute](https://github.com/solana-foundation/confidential-compute) · [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) · [Solana Developer MCP](https://solana.com/docs/intro/coding-with-agents) · [Solana Agent Skills](https://solana.com/skills) · [Pyth](https://docs.pyth.network/price-feeds) · [Jupiter](https://dev.jup.ag/docs/price/v3) · [Raydium](https://docs.raydium.io/)

MIT; see [LICENSE](LICENSE). Balance, price, signer and x402 code is adapted from the author's earlier CoralOS project (MIT). `attestation/` and `tests/fixtures/upstream-wire-compat.json` derive from solana-foundation/confidential-compute and are Apache-2.0; see [LICENSE-APACHE](LICENSE-APACHE). Not endorsed by the Solana Foundation.
