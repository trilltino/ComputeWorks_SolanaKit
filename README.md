# ComputeWorks SolanaKit

Small TypeScript primitives for [ComputeWorks](https://luma.com/g8mm8h5v) Track 3: Verifiable AI Agents. The kit covers Solana balances and prices, model tool calling, ordinary signing, x402 paid APIs, and inspection of Solana Confidential Compute records and transactions. Each piece works on its own. **Development preview, devnet by default.** This is not a secure agent framework and not a track solution: you design, enforce and prove the boundaries.

## Track 3: Verifiable AI Agents

The brief, from the [event page](https://luma.com/g8mm8h5v) (Saturday 12 December 2026, six hours of building, five-minute demo):

> Let an agent use credentials and tools, and publish a proof that it never left the harness. Build an agent that calls only the tools its harness allows and signs each call from inside that sandbox, or a checker that rejects any action the harness did not permit. Show us the allowed tool call completing, the escape failing, and a record anyone can check, using Solana confidential compute.

"The escape failing" can be shown in two ways, and both fit the brief:

- **Harness-focused.** An allowed operation runs; an unauthorised one is attempted, and your enforcement stops it.
- **Checker-focused.** Valid evidence passes; modified, forged or out-of-policy evidence is rejected by an independent checker.

Your business use case defines what the agent may do. The harness enforces it, the sandbox isolates execution and credentials, and the evidence records what happened. Confidential compute can establish where a workload or its key ran. The checker compares the evidence with the expected policy. Confidential compute does not enforce your policy, stop prompt injection or prove that every action was recorded.

## Getting started

Requires Node.js 22.16 or later and npm.

```sh
npm ci
npm run typecheck
npm test                      # 42 offline tests, no network
npm run example:balance -- CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5
```

| Command | Does | Needs |
|---|---|---|
| `npm run example:balance -- <ADDRESS>` | SOL, SPL Token and Token-2022 balances | nothing |
| `npm run example:price -- SOL/USD` | Pyth oracle price from Solana | nothing |
| `npm run example:price -- <MINT>` | Jupiter USD price of a mainnet mint | nothing (optional `JUPITER_API_KEY`) |
| `npm run example:message` | sign, verify, tamper, fail | nothing |
| `npm run example:tools -- "<QUESTION>"` | model tool calling over the read-only tools | `OPENAI_API_KEY`, `OPENAI_MODEL` |
| `npm run example:api` | local x402 paid API | `X402_PAY_TO` |
| `npm run example:purchase -- --inspect` | show the API's 402 terms; signs nothing | a running `example:api` |
| `npm run example:purchase` | buy the resource with devnet USDC | `X402_PAYER_KEYPAIR` with devnet USDC |
| `npm run example:attestation -- <PUBKEY>` | inspect a Mode A attested-signer record | nothing |
| `npm run example:transaction -- <SIGNATURE>` | inspect a transaction for verifier instructions | nothing |

Copy `.env.example` to `.env` for settings; every variable is listed there. Code lives in `src/` (`solana/`, `x402/`, `attestation/`), examples in `examples/`, tests in `tests/`.

## Solana tools

`src/solana/` reads through [Solana Kit](https://github.com/anza-xyz/kit). Every function takes an `rpc` argument; `createRpc()` uses `SOLANA_RPC_URL` or devnet.

- `getSolBalance(rpc, address)` returns lamports and SOL as exact strings, with the slot.
- `getTokenBalances(rpc, owner)` returns SPL Token and Token-2022 accounts. Each has the exact base-unit `amount`, `decimals`, and `units` (amount shifted by decimals). `rpcUiAmountString` is the RPC's display value; for interest-bearing or scaled Token-2022 mints it includes the mint's multiplier.
- `getOraclePrice(rpc, feed)` reads Pyth's sponsored push-feed account on the RPC's cluster, together with the Clock sysvar in one call. It returns the exact price and confidence, exponent, publish time and age. It rejects partially verified updates and anything older than `maxAgeSeconds` (default 60). On 2026-11-30 SOL/USD was fresh on devnet and mainnet, and USDC/USD only on mainnet. BTC/USD and ETH/USD were hours to days old on both, so they are refused. Pyth's Hermes HTTP API needs an API key since the Pyth Core upgrade, so it is not used.
- `getTokenPrice(mint)` calls Jupiter Price API V3: `lite-api.jup.ag` without a key, `api.jup.ag` with `JUPITER_API_KEY`. It reports mainnet market prices in USD. Jupiter gives no publish time or confidence, so both are `null`. `priceSlot` is Jupiter's `blockId`, and `usdPrice` is Jupiter's floating-point number, so do not settle money with it.

Addresses are parsed with Kit's `address()`, which requires exactly 32 decoded bytes. Amounts are integer strings or `bigint`, never floats.

`src/solana/signer.ts` keeps the wallet steps apart:
- `loadKeypairFile(path)` loads a `solana-keygen` JSON file. Keep it outside the repo; `*keypair*.json` is gitignored.
- `buildSolTransfer` constructs a transaction.
- `signTransfer` signs it, without network access.
- `submitTransaction` is a separate, explicit send.

## AI model integration

The model runs off-chain and only proposes tool calls; your process executes them. `examples/tool-calling/tools.ts` defines four read-only tools with strict schemas. `runTool(name, argumentsJson)` checks the arguments at runtime and runs the real function. Unknown tools, bad JSON, extra or missing arguments and RPC failures all come back to the model as error results. `agent.ts` uses OpenAI Chat Completions, with at most 4 model requests, 4 tool calls per turn and a 30-second timeout. The model never gets a wallet.

To use another model:
- **OpenAI-compatible servers**, such as local model servers: set `OPENAI_BASE_URL`.
- **Claude (Anthropic API) or Gemini:** replace the single `create()` call with that SDK and pass each tool-use block's name and JSON input to `runTool`.

No provider abstraction is included.

## Paid APIs with x402

Built on the official x402 v2 SDK (`@x402/core`, `@x402/svm`, `@x402/express`) with the public facilitator at `https://x402.org/facilitator`. On 2026-11-30 that facilitator listed `exact` payments on Solana devnet, `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`.

**Server.** `createPaidApi(route, facilitator, handler)` in `src/x402/server.ts` protects one GET route with an exact price in base units. The middleware asks the facilitator to verify the payment, runs your handler, then settles. If settlement fails, the handler's response is discarded and the server answers 402. `example:api` serves `GET /market-data`, which returns synthetic demonstration data, labelled as such. It costs 1000 base units (0.001 devnet USDC, mint `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`).

**Client.** `purchase(url, terms, payer, createPayment)` in `src/x402/client.ts`:

1. Accepts only an `https` URL, or `http` to localhost. It does not follow redirects.
2. Reads and schema-checks the `PAYMENT-REQUIRED` terms.
3. Keeps only options that match your configured network, asset, recipient and maximum amount. Every field is validated.
4. Picks one option and freezes it.
5. Has it signed by the official exact SVM scheme. The SDK's own spend controls are set to the same cap.
6. Refuses to send unless the signed payload carries exactly those terms.
7. Retries once and reports the outcome.

| Status | Meaning |
|---|---|
| `no-payment-required` | Not a 402. Nothing was signed. |
| `not-attempted` | No acceptable terms, or signing failed. Nothing was sent. |
| `rejected` | Payment sent; the server refused it and reported no transaction. |
| `settled` | Server reported settlement with a transaction signature and returned the resource. |
| `settled-resource-failed` | Server reported settlement, but the resource request failed. |
| `unknown` | Payment sent; the outcome cannot be established. Do not retry blindly. |

`settled` is the server's claim. `checkPaymentOnChain(rpc, signature, expected)` checks it independently: the transaction succeeded, and the payer's and recipient's balances of the asset changed by exactly the amount. That proves a payment happened, not that the right resource was delivered.

**Running it.** Start the server with `X402_PAY_TO=<devnet address> npm run example:api`. Then run `npm run example:purchase -- --inspect` to see the terms. To buy, set `X402_PAYER_KEYPAIR` and `X402_PAY_TO` (the expected recipient) and run `npm run example:purchase`.
- The payer needs devnet USDC from Circle's faucet. It needs no SOL, because the facilitator pays the fee.
- The recipient must already have a devnet USDC token account. Otherwise the facilitator refuses with `invalid_exact_svm_recipient_ata_missing`.
- Payment terms come from your configuration, never from a model or the server. Mainnet requires `allowMainnet: true`.
- Budgets, provider allowlists, rate limits and concurrency-safe spending are yours to build.

## Signing and confidential compute

These establish different things:

| Evidence | Establishes | Does not establish |
|---|---|---|
| Ordinary Ed25519 signature (`signMessage`, `verifyMessage`) | the holder of a key signed these exact bytes | where the key lives, or what the signer was allowed to do |
| Successful Solana transaction | its instructions executed as signed | that the action was authorised off-chain |
| x402 settlement | a token transfer to the seller | that the resource was correct or delivered |
| Mode A attested-signer record | the verifier program accepted hardware evidence binding this key, platform and measurement, until expiry | anything the key signed later, or what the workload did |
| Mode B pair in one transaction | the verifier accepted evidence that commits to the exact next instruction | anything outside that instruction |
| Authorised external API call | nothing in this kit; that is your evidence design | |

[Solana Confidential Compute](https://github.com/solana-foundation/confidential-compute) (Apache-2.0, unaudited, devnet beta) has a verifier program at `EKfHCTnsbRQfURsdmzkmuoxUx7DVt8WsQ5X7t49ZZZh`. It checks hardware reports and writes records.

**Signer records.** `inspectSignerRecord(rpc, pubkey)` in `src/attestation/accounts.ts` derives the `attested_signer_v2` record address and reads it with the Clock sysvar in one finalized call. It checks the owner, the 154-byte V2 layout, that the record names this signer, the canonical bump and the platform. It reports revocation (`expires_slot == 0`), slot expiry (inclusive) and Unix expiry (exclusive). That result is **RECORD INSPECTED**.

`verifyTrustedSigner(inspection, { platform, measurement })` gives **TRUSTED ACTIVE IDENTITY VERIFIED** only when all of the above pass, the record is live, and the platform and measurement equal values you got from a source you trust. Only AMD SEV-SNP, AWS Nitro and Intel TDX can be trusted here:
- NVIDIA records are rejected upstream as unauthenticated. The four on devnet carry the ASCII label `NVIDIA_H100_CC_RIM_VBIOS_DRIVER1` as their "measurement", and all are expired.
- GCP Confidential Space stores an image digest whose 48-byte encoding this kit has not validated, so it is inspect-only.

**Transactions.** `inspectTransaction(rpc, signature)` in `src/attestation/transactions.ts` reports whether the transaction succeeded, which programs it called, and its verifier instructions with their modes. For AMD registrations it also shows the report's claimed signer and measurement. For each Mode B verifier instruction it recomputes upstream's V3 action hash over the next instruction and compares it with the hash the verifier committed to. It does not re-verify the hardware evidence, which the program checked when the transaction ran. It handles legacy and v0 messages without address lookup tables.

**Ported from upstream.** The decoder, action hash and test vectors are ported from upstream revision `53e4e42` (2026-11-25), because upstream's TypeScript SDK is not published on npm. They match upstream's fixtures byte for byte.

**What upstream offers today.** The sidecar's `POST /v1/sign` signs only screened Solana transactions: verifier instructions, and consumer instructions that directly follow their own Mode B verifier instruction. It never signs arbitrary messages or application output. The announced "machine signs its answers" flow is not exposed by any open interface. solana.ai states that its Confidential Chat "doesn't use that program yet"; that chat checks Tinfoil's attestation in the browser. So this kit has no attested signing example and no fabricated evidence.

## What participants build

Your business use case and the agent's mandate. Your harness's tool permissions. Network and filesystem restrictions. Credential isolation. Spending and transaction policies. Your signed execution evidence schema: what is signed, by which key, and how it binds to Solana. An independent checker that compares the evidence with the policy. Escape attempts and adversarial tests.

A tool allowlist in an ordinary process is not a sandbox. A temporary working directory does not hide credentials or block the network.

## Project directions

- **Beginner: independent evidence checker.** Use `verifyMessage`, `inspectSignerRecord` and `inspectTransaction`. Define what evidence you accept, then show forged, modified or out-of-policy evidence being rejected.
- **Intermediate: mandate-bound agent.** Give a model the read-only tools and an x402 purchase primitive behind your own permission and spending rules. Record what happened and check it.
- **Advanced:** a restricted transaction agent, a confidential API gateway, a capability-restricted MCP server or a custom attested consumer program. These need stronger isolation, concurrency-safe policy, replay handling and claims anyone can check.

## Resources

- [Solana Kit](https://github.com/anza-xyz/kit) ([docs](https://www.solanakit.com/)): RPC, keys and transactions.
- [x402](https://github.com/x402-foundation/x402) and [x402.org](https://www.x402.org/): the protocol and SDK. `coinbase/x402` and `solana-foundation/x402` are forks of it. See also [Solana x402](https://solana.com/x402).
- [Solana Confidential Compute](https://github.com/solana-foundation/confidential-compute) and [solana.ai/confidential-compute](https://solana.ai/confidential-compute).
- [Solana Developer MCP](https://mcp.solana.com): a documentation MCP for coding assistants (docs search and retrieval, Anchor and Pinocchio code checks). It is not a tool gateway for your agent.
- [Solana dev skill](https://github.com/solana-foundation/solana-dev-skill): an Agent Skill that teaches coding assistants current Solana practice.
- [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) is optional and not included. Version 2.0.10, last published in September 2025, is built on web3.js v1. You can wrap the functions in `src/solana/` as its actions.
- [Pyth price feeds](https://docs.pyth.network/price-feeds) and [Jupiter Price API](https://developers.jup.ag/docs/price).

## Validation and limitations

**Offline.** `npm ci`, `npm run typecheck` and `npm test` (42 tests) pass on Node 22 with pinned dependencies:
- `@solana/kit` 8.6.0 and `@solana-program/system` 0.16.0
- `@x402/core`, `@x402/svm` and `@x402/express` 2.32.0, with `express` 5.3.0
- `openai` 7.65.0 and `typescript` 5.9.3

The tests use injected RPC and HTTP, a fake facilitator, generated keys, synthetic records, and upstream's SDK test vectors (synthetic keys, not genuine attestations).

**Live checks on 2026-11-30**:

| Check | Result |
|---|---|
| Devnet SOL and token balances | PASS |
| Pyth push feed: SOL/USD on devnet and mainnet, USDC/USD on mainnet | PASS (6 to 37 s old) |
| Pyth BTC/USD and ETH/USD (both clusters), USDC/USD (devnet) | PASS: refused as stale (46 minutes to 12.5 days old) |
| Jupiter Price API V3 (keyless) | PASS |
| Ordinary signing example | PASS |
| x402 server start and 402 terms from the x402.org facilitator | PASS |
| x402 payment signed by the SDK and sent to the facilitator from an unfunded wallet | PASS: refused (`invalid_exact_svm_recipient_ata_missing`), resource withheld |
| x402 terms with the wrong expected recipient | PASS: not signed or sent |
| x402 devnet settlement | BLOCKED: no funded devnet wallet. The RPC faucet is closed (HTTP 410), and devnet SOL and USDC need web faucets. |
| Model tool calling | NOT RUN: no model credentials. All four tools ran live through `runTool`: PASS |
| Signer record inspection | PASS: the four devnet records are NVIDIA and expired, so they are not trusted; a missing record is reported as missing |
| Transaction inspection | PASS on NVIDIA and Nitro verifier transactions, including failed ones. Mode B matching is tested only on upstream's fixture; no Mode B transaction was found on devnet |
| Hardware-attested signing | BLOCKED: no supported workflow (see below) |

**Upstream limitations, still open on 2026-11-30:**
- The shared verifier accepts only measurements its authority approved, and AMD needs a cached VCEK certificate.
- Authentic on-chain P-384 verification for AMD is blocked by upstream issue #265. Upstream's GCP guide says not to spend deployment fees expecting a positive result.
- An AMD Mode B transaction is 1,264 bytes, over the 1,232-byte packet limit, and staged Mode B is unsupported.
- The sidecar signs consumer actions only on the AMD and Nitro backends.
- Confidential Space needs a published image and a launch policy.
- The deployed devnet verifier was last deployed on 26 October 2026 (slot 515414308), a month before the inspected source, so its behaviour may differ.
- Google Cloud credits do not remove any of these.

**Needed from organisers for a genuine attestation demo:**
- an approved workload measurement or a pre-registered enclave;
- a working hosted environment, or a supported way to sign application output;
- public evidence fixtures for checker teams: a live Mode A record and a real Mode B transaction;
- devnet SOL and USDC for x402.

**Not provided, on purpose:** a harness, policy engine, evidence or receipt protocol, budget enforcement, sandbox, or a complete checker.

## Licence

MIT; see [LICENSE](LICENSE). The Solana balance, price, signer and x402 code is adapted from the author's earlier CoralOS project, under the same MIT licence. The parts derived from [solana-foundation/confidential-compute](https://github.com/solana-foundation/confidential-compute) are Apache-2.0; see [LICENSE-APACHE](LICENSE-APACHE). That covers `src/attestation/` (record layout, action hashing, instruction offsets) and `tests/fixtures/upstream-wire-compat.json`. This project is not endorsed by the Solana Foundation.
