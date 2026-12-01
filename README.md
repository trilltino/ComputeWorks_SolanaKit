# ComputeWorks SolanaKit

ComputeWorks SolanaKit provides reusable TypeScript primitives for building verifiable AI agents on Solana: typed tools, blockchain operations and confidential compute verification. Participants implement their own harness, authorisation and evidence.

## What You Can Build

| Domain               | You get                                  | Import from                          |
| -------------------- | ---------------------------------------- | ------------------------------------ |
| Tools                | Typed, runtime-validated tool calls      | `tools/index.ts`, `tools/solana.ts`  |
| Solana               | Reads, transactions and ordinary signing | `solana/index.ts`                    |
| Confidential compute | Record checks and commitments            | `confidential-compute/index.ts`      |
| Sidecar              | Status, identity and signing             | `confidential-compute/runtime.ts`    |
| Operator only        | Sidecar enrolment and renewal            | `confidential-compute/enrollment.ts` |

## Quick Start

Requires Node.js 22.18 or later:

```sh
npm ci
npm test          # offline: no network, keys, funds or hardware
npm run starter   # offline: one typed tool and a fixed fixture
```

Without a question, the starter's call is deterministic, not model inference. To ask a model, copy `.env.example` to `.env`, set `OPENAI_API_KEY` and `OPENAI_MODEL` (and `OPENAI_BASE_URL` for a compatible server), then run:

```sh
npm run starter -- "<question>"
```

The model can call the read-only Solana tools and the starter's own tool. Devnet is the default.

## Start Here

The calls most Track 3 projects need first:

| To                         | Call                                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------------- |
| Limit which tools can run  | `defineTool`, `createRegistry`, `runTool`                                                      |
| Give a model read access   | `READ_ONLY_SOLANA_TOOLS`                                                                       |
| Read the chain             | `createRpc`, `getSolBalance`, `getTokenBalances`, `getClusterIdentity`                         |
| Sign and check a message   | `loadKeypairFile` or `generateDevKey`, `signMessage`, `verifyMessage`                          |
| Record a hash on chain     | `buildMemo`, `signTransaction`, `submitTransaction`, `confirmTransaction`                      |
| Send SOL                   | `buildSolTransfer`, `signTransaction`, `submitTransaction`, `confirmTransaction`               |
| Check attestation records  | `inspectSignerRecord`, `verifyTrustedSigner`, `inspectTransaction`                             |
| Sign on confidential hosts | `createSidecarClient`, `getSidecarStatus`, `verifySidecarIdentity`, `requestAttestedSignature` |

A memo is public and permanent, so record a hash rather than the data. To read one back, fetch the transaction and pass its bytes to `decodeWireTransaction`: the memo is the instruction data. Check that it succeeded and who signed it.

## Add a Tool

One Zod schema supplies runtime validation, its TypeScript type and model-facing JSON Schema:

```ts
import { z } from 'zod';
import { createRegistry, defineTool, runTool } from '../../tools/index.ts';

const hasFunds = defineTool({
  name: 'has_funds',
  description: 'Whether an exact lamport amount is positive.',
  input: z.strictObject({
    lamports: z
      .string()
      .max(20)
      .regex(/^(0|[1-9][0-9]*)$/),
  }),
  run: ({ lamports }) => ({ hasFunds: BigInt(lamports) > 0n }),
});

const registry = createRegistry([hasFunds]);
console.log(await runTool(registry, 'has_funds', '{"lamports":"10"}', {}));
```

In `examples/starter/agent.ts`, define your tool beside `formatLamportsTool` and add it to the model's registry. A registry is not authorisation or a sandbox. Built-in read-only tools receive no wallet.

## Confidential Compute

`index.ts` works from RPC or saved data. `runtime.ts` needs a running official sidecar, and attested signing needs confidential hardware.

Run these as separate checks. Take the expected platform and measurement from a source you trust, never from the workload.

1. `inspectSignerRecord`, then `verifyTrustedSigner`, checks a Mode A record against those expectations.
2. `inspectTransaction` checks execution and Mode B commitments.
3. `getSlotHashNonce`, `hashCompiledAction` and `computeCommitment` compute the bytes hardware evidence must bind. Compute them on the exact message you submit.
4. `verifySidecarIdentity` compares sidecar claims with the chain and your expectations.
5. `requestAttestedSignature` signs your supplied transaction and submits nothing. Call it only after step 4 reports `verified`.

This is not a confidential-execution demonstration. Decoding shows no acceptance; a commitment shows no attestation; an active record does not prove current confinement; a valid signature proves neither key location nor policy compliance.

The sidecar is loopback only at an address your application chooses. Keep `enrollment.ts` and its operator token away from application and model code. Enrolment costs fees; never retry it blindly.

## Developer MCP and Skill

The optional Solana Developer MCP is configured for Codex in `.codex/config.toml`, Cursor in `.cursor/mcp.json` and Claude Code in `.mcp.json`. Codex reads `AGENTS.md`; `CLAUDE.md` imports the same instructions for Claude Code. The pinned skill is `solana-foundation/solana-dev-skill@c9da2624cc6baca5c8c2123ea50d92ef19f1c917`; restore it with `npx skills@1.9.1 install --frozen-lockfile -y`. These integrations do not run during `npm ci` or enforce runtime behavior.

## What You Must Build

Your solution must provide its business mandate, authorisation, harness enforcement, credential isolation, network and filesystem restrictions, spending policy, application evidence and independent checks. The kit has no payment or price feed code: for payments use [x402](https://github.com/x402-foundation/x402) directly. For other capabilities, use [Solana Agent Kit](https://github.com/sendaifun/solana-agent-kit) or [Agent Registry](https://solana.com/agent-registry).

## Current Limitations

Checked against upstream [`53e4e42`](https://github.com/solana-foundation/confidential-compute/tree/53e4e42dd4557013af2fb5781d652bb434f77550) on 30 November 2026. It is unaudited, devnet-only and not for production keys or data.

- AMD and Nitro P-384 verification fails closed. Their Mode B evidence also exceeds legacy/v0 packet limits; staged Mode B does not exist, so consumer actions cannot currently be attested end to end.
- GCP and Intel TDX use other paths, but neither enrolment is demonstrated. GCP Mode B binds no workload key; NVIDIA enrolment is disabled.
- Sidecar signing covers Solana transactions only. Lookup tables and arbitrary application-output signing are unsupported.
- The upstream TypeScript SDK is not on npm, so this kit decodes pinned layouts and builds no attestation transactions.

A live session needs supported hardware, an approved measurement, a compatible verifier, an operator-run sidecar and a funded fee payer. Fixtures are not attestations.

## Licence

MIT; see [LICENSE](LICENSE). Confidential-compute derivatives are Apache-2.0; see [LICENSE-APACHE](LICENSE-APACHE). Not endorsed by the Solana Foundation.

[Solana Kit](https://github.com/anza-xyz/kit) | [confidential compute](https://github.com/solana-foundation/confidential-compute)
