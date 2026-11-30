// npm run starter:custom-tool -- <ADDRESS> [<ADDRESS> ...]
// Adding a tool without touching the shared modules or model loop:
//   1. reuse a module function;  2. define its input schema;  3. register it;
//   4. test it (tests/tools.test.ts runs every tool through the shared conformance checks).
// The new tool takes an array and an optional enum, so its JSON Schema is printed too.
// No model is needed: the call below is the one a model would propose.
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createRpc, getSolBalance, safeErrorMessage } from '../../solana/index.ts';
import { createRegistry, defineTool, runTool } from '../../tools/index.ts';
import { READ_ONLY_SOLANA_TOOLS, type SolanaToolContext } from '../../tools/solana.ts';

export const getSolBalancesTool = defineTool({
  name: 'get_sol_balances',
  description: 'SOL balances of up to five Solana addresses, read concurrently.',
  input: z.strictObject({
    addresses: z.array(z.string().max(64)).min(1).max(5).describe('Base58 Solana addresses'),
    commitment: z.enum(['confirmed', 'finalized']).optional().describe('Default confirmed'),
  }),
  run: ({ addresses, commitment }, context: SolanaToolContext & { signal: AbortSignal }) =>
    Promise.all(
      addresses.map((address) =>
        getSolBalance(context.rpc, address, {
          signal: context.signal,
          commitment: commitment ?? 'confirmed',
        }),
      ),
    ),
});

async function main(addresses: string[]) {
  // Pass this registry to runToolLoop() in agent.ts to offer the tool to a model.
  const registry = createRegistry([...READ_ONLY_SOLANA_TOOLS, getSolBalancesTool]);
  const definition = registry.definitions.find((candidate) => candidate.name === 'get_sol_balances');
  console.log(JSON.stringify(definition, null, 2));
  const context = { rpc: createRpc(process.env.SOLANA_RPC_URL) };
  const result = await runTool(registry, 'get_sol_balances', JSON.stringify({ addresses }), context);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const addresses = process.argv.slice(2);
  if (addresses.length === 0) {
    console.error('Usage: npm run starter:custom-tool -- <ADDRESS> [<ADDRESS> ...]');
    process.exitCode = 1;
  } else {
    main(addresses).catch((error: unknown) => {
      console.error('Custom tool example failed:', safeErrorMessage(error));
      process.exitCode = 1;
    });
  }
}
