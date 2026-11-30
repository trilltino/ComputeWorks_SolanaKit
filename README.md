# ComputeWorks SolanaKit

ComputeWorks SolanaKit provides reusable TypeScript primitives for building verifiable AI agents on Solana: typed tools, blockchain operations, x402 payments and confidential compute verification. Participants implement their own harness, authorisation and evidence.

## What You Can Build

| Domain               | You get                                                         | Import from                                      |
| -------------------- | --------------------------------------------------------------- | ------------------------------------------------ |
| Solana               | Balance and price reads, transactions, ordinary signing         | `solana/index.ts`                                |
| Tools                | Typed, validated calls a model may request                      | `tools/index.ts`, `tools/solana.ts`              |
| Payments             | x402 v2 buying and selling, settlement verification             | `x402/client.ts`, `x402/server.ts`               |
| Confidential compute | Record and transaction inspection, commitments, sidecar signing | `confidential-compute/index.ts`                  |
| Operator only        | Sidecar enrolment and key renewal                               | `confidential-compute/enrollment.ts` (see below) |

## Quick Start

With Node.js 22.18 or later:

```sh
npm ci
npm test          # offline: no network, keys, funds or hardware
npm run starter   # offline: one typed tool, called from a fixed fixture
```

The starter's call is a fixture, not model inference. For other examples, copy `.env.example` to `.env`. Devnet is the default.

| Command                                                     | Needs                                     |
| ----------------------------------------------------------- | ----------------------------------------- |
| `npm run example:message`                                   | nothing                                   |
| `npm run example:balance -- <ADDRESS>`                      | network                                   |
| `npm run example:price -- SOL/USD` (or a mainnet mint)      | network                                   |
| `npm run starter:model -- "<question>"`                     | model API key, or a compatible server     |
| `npm run example:payment-server`                            | network, a recipient address              |
| `npm run example:purchase -- --inspect <URL>`               | the URL; no wallet                        |
| `npm run example:purchase`                                  | a funded wallet                           |
| `npm run example:confidential-inspect -- signer <KEY>`      | network                                   |
| `npm run example:confidential-inspect -- transaction <SIG>` | network                                   |
| `npm run example:action-commitment -- <DATA_HEX>`           | network                                   |
| `npm run example:confidential-inspect -- sidecar`           | a running official sidecar                |
| `npm run example:attested-signing -- <TX_FILE>`             | confidential hardware; limited, see below |

## Adding Your Own Tool

Start in `examples/starter/custom-tool.ts`. One Zod schema gives the runtime check, the TypeScript type and the model's JSON Schema:

```ts
import { z } from 'zod';
import { createRpc, getSolBalance } from '../../solana/index.ts';
import { createRegistry, defineTool, runTool } from '../../tools/index.ts';
import type { SolanaToolContext } from '../../tools/solana.ts';

const hasFunds = defineTool({
  name: 'has_funds',
  description: 'Whether a Solana address holds any SOL.',
  input: z.strictObject({ address: z.string().max(64) }),
  run: async ({ address }, context: SolanaToolContext & { signal: AbortSignal }) => {
    const balance = await getSolBalance(context.rpc, address, { signal: context.signal });
    return { hasFunds: balance.lamports !== '0' }; // your business logic
  },
});

const registry = createRegistry([hasFunds]);
const proposed = JSON.stringify({ address: '11111111111111111111111111111111' });
console.log(await runTool(registry, 'has_funds', proposed, { rpc: createRpc() }));
```

To offer it to a model, register it in `examples/starter/agent.ts`. `runTool` returns errors instead of throwing, and limits size and time; a tool that ignores its `AbortSignal` keeps running. **A registry is not authorisation or a sandbox.** The built-in `READ_ONLY_SOLANA_TOOLS` receive no wallet.

## Solana and Payments

**Sell.** Set `X402_PAY_TO` to a devnet address with a USDC token account, then run `npm run example:payment-server`. The handler runs before settlement, so keep it free of side effects.

**Inspect.** `npm run example:purchase -- --inspect http://localhost:4021/market-data`. This works with any x402 v2 endpoint, including those in the [pay.sh catalogue](https://catalog.pay.sh/v1/skills.json), and signs nothing. Gateways that ask for MPP are refused by name.

**Buy.** Set `X402_PAY_TO` to the recipient you expect and `X402_PAYER_KEYPAIR` to a wallet file kept outside the repository. Get devnet USDC from the [Circle faucet](https://faucet.circle.com/); the facilitator pays the fee. Run `npm run example:purchase`.

The merchant's offer never overrides your recipient, asset, network or cap. The buyer inspects the signed transaction, sends it once, and verifies settlement against it. Never retry an `unknown` outcome before checking the chain. Mainnet needs `X402_NETWORK=mainnet`, `X402_ASSET`, `X402_MAX_AMOUNT` and `--mainnet`, and spends real funds.

pay.sh's sandbox is a Surfpool simulator reporting mainnet's genesis hash. This buyer refuses to pay through it.

## Confidential Compute

Work through these in order:

1. **Inspect a signer** (`signer <KEY>`): is the Mode A record sound and active, and does it match `ATTESTATION_EXPECTED_PLATFORM` and `ATTESTATION_EXPECTED_MEASUREMENT`? Take both from a source you trust.
2. **Inspect a transaction** (`transaction <SIGNATURE>`): did it execute, and does each Mode B commitment match the next instruction?
3. **Commit to an action** (`example:action-commitment`): the 32 bytes a hardware report must bind.
4. **Check a sidecar** (`sidecar`): compare its claims with the chain and your expectations.
5. **Request a signature** (`example:attested-signing`): sign a transaction you supply, verify the result, submit nothing.

These are separate steps, **not a confidential execution demonstration**:

| Result                     | Does not show                           |
| -------------------------- | --------------------------------------- |
| Decoded record or evidence | that anything accepted it               |
| Computed commitment        | that hardware attested to it            |
| Trusted active record      | the key is still enclosed, or has acted |
| Valid signature            | where the key lives                     |
| Successful transaction     | your policy was followed                |

The sidecar is loopback only, at an address your application chooses. Keep `enrollment.ts` and its token away from application and model code. Enrolment costs fees; never retry it blindly.

## Developer MCP and Skills

Optional, for your coding assistant. The Solana Developer MCP is configured in `.mcp.json`, `.cursor/mcp.json` and `.codex/config.toml`. The skill `solana-foundation/solana-dev-skill@c9da2624cc6baca5c8c2123ea50d92ef19f1c917` is pinned in `skills-lock.json`; restore it with `npx skills@1.9.1 install --frozen-lockfile -y`. Neither runs during `npm ci` or enforces anything at runtime.

## What You Must Build

The business mandate, tool authorisation, harness enforcement, credential isolation, network and filesystem restrictions, spending policy, application evidence, independent compliance checks and adversarial escape demonstrations.

For capabilities outside this kit, use [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) or [Agent Registry](https://solana.com/agent-registry) directly.

## Current Limitations

Checked against upstream [`53e4e42`](https://github.com/solana-foundation/confidential-compute/tree/53e4e42dd4557013af2fb5781d652bb434f77550) on 30 November 2026. It is unaudited, deployed only to devnet, and says not to use it with production keys or data.

- **AMD and Nitro:** the on-chain build cannot verify P-384 and fails closed (called issue #265 in upstream's documents).
- **Consumer actions cannot be attested end to end today.** The sidecar signs them only after AMD or Nitro Mode B evidence, which is blocked as above. Size is a second limit: upstream's Mode B builders and this kit's signing call use legacy and v0 transactions (1,232 bytes). Devnet's 4,096-byte v1 could hold AMD evidence, not the recorded Nitro document. Staged Mode B does not exist.
- **GCP and Intel TDX** use other verification paths; neither enrolment is demonstrated here. GCP Mode B binds no workload key, and upstream says to deploy a current build before using TDX instructions. NVIDIA enrolment is disabled.
- Lookup tables and arbitrary application-output signing are unsupported.
- The upstream TypeScript SDK is not on npm, so this kit decodes pinned layouts and builds no attestation transactions.

A live enclave session needs supported hardware, an approved measurement, a verifier deployment that accepts its evidence, an operator-run sidecar, trusted expectations and a funded fee payer. Test fixtures are not attestations.

## Licence and Resources

MIT; see [LICENSE](LICENSE). Balance, price, signer and x402 code is adapted from the author's earlier CoralOS project (MIT). `confidential-compute/` and `tests/fixtures/upstream-wire-compat.json` derive from [solana-foundation/confidential-compute](https://github.com/solana-foundation/confidential-compute) and are Apache-2.0; see [LICENSE-APACHE](LICENSE-APACHE). Not endorsed by the Solana Foundation.

[Solana Kit](https://github.com/anza-xyz/kit) · [x402](https://github.com/x402-foundation/x402) · [pay.sh](https://pay.sh/docs) · [Pyth](https://docs.pyth.network/price-feeds) · [Jupiter](https://dev.jup.ag/docs/price/v3)
