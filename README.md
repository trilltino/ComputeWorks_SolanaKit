# ComputeWorks SolanaKit

Small, typed TypeScript primitives for [ComputeWorks](https://luma.com/g8mm8h5v) Track 3: Solana reads, ordinary signing, x402 payments, model tool calling, and inspection of Solana Confidential Compute records and transactions. Each piece works on its own, defaults to devnet, and validates every external input. It is a starter, not an agent framework or a track solution: you decide what your agent may do, enforce it, and prove it.

## Track 3

> Let an agent use credentials and tools, and publish a proof that it never left the harness. Build an agent that calls only the tools its harness allows and signs each call from inside that sandbox, or a checker that rejects any action the harness did not permit. Show us the allowed tool call completing, the escape failing, and a record anyone can check, using Solana confidential compute.

Keep four things apart:

- **Business scope:** what the agent is for and may do. You define it.
- **Harness enforcement:** the code that allows or refuses each action. A tool list in an ordinary process is not enforcement on its own.
- **Sandbox isolation:** what the agent's process can reach (credentials, network, files).
- **Independently verifiable evidence:** a record someone else can check against the policy without trusting you.

This kit provides safe operations and verification primitives. Defining, enforcing and proving the boundary is the challenge.

## Quick Start

Requires Node.js 22.16 or later.

```sh
npm ci
npm run typecheck
npm test                    # offline and deterministic: no network, keys or model
npm run example:balance -- 4j9MagjGbc7Ks3U2ZAAbQQR1tPvBE6hShT6wvhQwnRHf
```

Optional settings are in `.env.example` (copy it to `.env`); `SOLANA_RPC_URL` selects the cluster.

## Available Examples

| Command                               | Shows                                  | Needs                                |
| ------------------------------------- | -------------------------------------- | ------------------------------------ |
| `example:balance -- <ADDRESS>`        | SOL, SPL Token and Token-2022 balances | nothing                              |
| `example:price -- SOL/USD`            | Pyth price from its on-chain feed      | nothing                              |
| `example:price -- <MINT>`             | Jupiter USD price of a mainnet mint    | nothing (`JUPITER_API_KEY` optional) |
| `example:message`                     | sign, verify, tamper, fail             | nothing                              |
| `example:custom-tool -- <ADDRESS>...` | adding a typed tool                    | nothing                              |
| `example:tools -- "<QUESTION>"`       | model tool calling                     | `OPENAI_API_KEY`, `OPENAI_MODEL`     |
| `example:api`                         | local x402 paid API                    | `X402_PAY_TO`                        |
| `example:purchase -- --inspect`       | the API's 402 terms; signs nothing     | a running `example:api`              |
| `example:purchase`                    | buy with devnet USDC                   | `X402_PAYER_KEYPAIR`, `X402_PAY_TO`  |
| `example:attestation -- <PUBKEY>`     | inspect an attested-signer record      | nothing                              |
| `example:transaction -- <SIGNATURE>`  | inspect verifier instructions          | nothing                              |

Run each with `npm run`. Public entry points are `src/solana/index.ts`, `src/x402/client.ts`, `src/x402/server.ts` and `src/attestation/index.ts`.

## Building Your Agent

Claude, GPT or a local model runs off-chain and only proposes tool calls; your application decides whether to run them. In `examples/tool-calling/tools.ts`, one zod schema per tool gives runtime validation, the TypeScript input type and the model's JSON Schema. `runTool` never throws: bad calls, timeouts and failures come back as errors with URLs removed. `agent.ts` uses the OpenAI Chat Completions API (or any compatible server via `OPENAI_BASE_URL`) with hard limits: at most 4 model requests (SDK retries off, tools disabled on the last), 8 tool calls and a 120-second deadline. For Claude or Gemini, replace the one `create()` call and pass each tool-use block to `runTool`.

Adding a tool does not touch the loop:

```ts
const getSolBalances = defineTool({
  name: 'get_sol_balances',
  description: 'SOL balances of up to five addresses.',
  input: z.strictObject({ addresses: z.array(z.string()).min(1).max(5) }),
  run: ({ addresses }, ctx) =>
    Promise.all(addresses.map((a) => getSolBalance(ctx.rpc, a, { signal: ctx.signal }))),
});
const registry = createRegistry([...READ_ONLY_TOOLS, getSolBalances]);
```

Wrap Jupiter swaps, Raydium, an MCP server, another oracle or a paid API the same way. The default tools are read-only; the model never gets a wallet. Which consequential tools exist, and who authorises them, is your design. A registry is not a sandbox.

## x402

Built on the official x402 v2 SDK (`@x402/core`, `@x402/svm`, `@x402/express`).

**Seller.** `createPaidApi(route, facilitator, handler)` protects one GET route with an exact price in base units. The middleware verifies the payment, runs your handler with its response held back, then settles. The response is released only after settlement succeeds. The handler has already run by then, so keep it free of side effects.

**Buyer.** `purchase(url, terms, payer, createPayment)` takes terms you configure: network, asset, maximum amount and the **recipient you expect**, which is required. It makes one GET and validates the 402. It picks one option and has it signed by `svmPaymentCreator`. It then checks that the signed transaction itself is exactly that transfer, sends it once, and never retries. Every outcome says whether a payment payload was sent: `no-payment-required`, `not-attempted`, `rejected`, `settlement-reported`, `settlement-reported-resource-failed` or `unknown`. A reported settlement is the merchant's claim. `verifySettlement(rpc, signature, expected)` checks it on-chain against the transaction you signed, at finalized commitment by default. It shows a payment happened, not that the resource was right.

**Running it.** `X402_PAY_TO=<devnet address> npm run example:api`, then `npm run example:purchase -- --inspect`. To buy, the payer needs devnet USDC (Circle's faucet; mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`) and no SOL. The recipient needs a devnet USDC token account. Mainnet requires `allowMainnet: true`. Budgets and allowlists are yours.

## Confidential Compute

These establish different things:

| Evidence                           | Establishes                                                                                   | Does not establish                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Ordinary signature (`signMessage`) | a key signed these bytes                                                                      | where the key lives                                         |
| Attested-signer record (Mode A)    | the verifier accepted hardware evidence binding a key, platform and measurement, until expiry | that the key is still in the enclave, or any action it took |
| Mode B pair                        | the verifier accepted evidence committing to the next instruction                             | anything outside that instruction                           |

`inspectSignerRecord` reads a record and the cluster clock in one finalized snapshot and reports three results: **RECORD INSPECTED** (structurally sound), **ACTIVE RECORD** (not revoked or expired), and, via `verifyTrustedSigner`, **TRUSTED ACTIVE IDENTITY VERIFIED** against a platform, measurement and verifier program that you configure independently. `inspectTransaction` reports execution, verifier instructions and, for each Mode B pair, structure, hash match and consumer match as separate facts. The decoders are ported from [solana-foundation/confidential-compute](https://github.com/solana-foundation/confidential-compute) at `53e4e42` (its TypeScript SDK is not on npm) and match upstream's test vectors.

**Not available:** a supported way to sign arbitrary agent output inside an enclave. Upstream's sidecar signs only screened Solana transactions. This kit simulates nothing.

## Project Directions

- **Beginner:** an evidence checker that accepts valid signatures, records and transactions and rejects forged, modified or out-of-policy ones.
- **Intermediate:** a mandate-bound agent: the read-only tools plus an x402 purchase behind your own permission and spending rules, with a checkable record.
- **Advanced:** a restricted transaction agent, a capability-limited MCP gateway or an attested consumer program.

## Validation and Limitations

**Offline:** `npm test` runs 62 tests on Node 22 (the CI matrix covers Linux, Windows and macOS). They use injected RPC and HTTP, the real x402 middleware with a fake facilitator, the real SDK signer against a local RPC stub, synthetic records, and upstream's test vectors. Nothing in them is a hardware attestation.

**Live, 2026-11-30:** PASS for devnet SOL, SPL Token and Token-2022 balances; Pyth SOL/USD on devnet and mainnet (stale feeds refused); Jupiter keyless; signing; custom tool; x402 server and 402 terms via x402.org; an SDK-signed (v1) payment from an unfunded wallet refused by the facilitator with the resource withheld; signer-record and transaction inspection. NOT RUN: model tool calling (no credentials; all four tools ran live through `runTool`). BLOCKED: x402 settlement (no funded devnet wallet) and hardware-attested signing (no supported workflow).

**For a genuine attestation demo, organisers must provide:** an approved workload measurement or pre-registered enclave, a hosted environment or supported way to sign output, a real Mode A record and Mode B transaction for checker teams, and devnet USDC. Upstream is a devnet beta: AMD verification is blocked by upstream issue #265, an AMD Mode B transaction exceeds the packet size limit, and NVIDIA records are rejected by consumers.

## Resources and Licence

[Solana Kit](https://github.com/anza-xyz/kit) · [x402](https://github.com/x402-foundation/x402) · [Solana Confidential Compute](https://github.com/solana-foundation/confidential-compute) · [Pyth price feeds](https://docs.pyth.network/price-feeds) · [Jupiter Price API](https://developers.jup.ag/docs/price) · [Solana Developer MCP](https://mcp.solana.com) (documentation for coding assistants)

MIT; see [LICENSE](LICENSE). Balance, price, signer and x402 code is adapted from the author's earlier CoralOS project (MIT). `src/attestation/` and `tests/fixtures/upstream-wire-compat.json` derive from solana-foundation/confidential-compute and are Apache-2.0; see [LICENSE-APACHE](LICENSE-APACHE). Not endorsed by the Solana Foundation.
