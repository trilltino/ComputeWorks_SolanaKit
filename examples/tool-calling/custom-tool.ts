// npm run example:custom-tool -- <ADDRESS> [<ADDRESS> ...]
// Adding a tool without touching the dispatcher or the model loop:
//   1. reuse a function from src/;  2. define its input schema;  3. register it;  4. test it
//      (see tests/tools.test.ts).
// The new tool takes an array and an optional enum, so its JSON Schema is printed too.
// No model is needed: the call below is the one a model would propose.
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createRpc, getSolBalance, safeErrorMessage } from '../../src/solana/index.ts';
import { createRegistry, defineTool, runTool, toolDefinitions, READ_ONLY_TOOLS } from './tools.ts';

export const getSolBalancesTool = defineTool({
  name: 'get_sol_balances',
  description: 'SOL balances of up to five Solana addresses, read concurrently.',
  input: z.strictObject({
    addresses: z.array(z.string().max(64)).min(1).max(5).describe('Base58 Solana addresses'),
    commitment: z.enum(['confirmed', 'finalized']).optional().describe('Default confirmed'),
  }),
  run: ({ addresses, commitment }, ctx) =>
    Promise.all(
      addresses.map((a) =>
        getSolBalance(ctx.rpc, a, { signal: ctx.signal, commitment: commitment ?? 'confirmed' }),
      ),
    ),
});

async function main(addresses: string[]) {
  // Pass this registry to runToolLoop() in agent.ts to offer the tool to a model.
  const registry = createRegistry([...READ_ONLY_TOOLS, getSolBalancesTool]);
  console.log(
    JSON.stringify(
      toolDefinitions(registry).find((d) => d.name === 'get_sol_balances'),
      null,
      2,
    ),
  );
  const result = await runTool(registry, 'get_sol_balances', JSON.stringify({ addresses }), {
    rpc: createRpc(process.env.SOLANA_RPC_URL),
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const addresses = process.argv.slice(2);
  if (addresses.length === 0) {
    console.error('Usage: npm run example:custom-tool -- <ADDRESS> [<ADDRESS> ...]');
    process.exitCode = 1;
  } else {
    main(addresses).catch((error: unknown) => {
      console.error('Custom tool example failed:', safeErrorMessage(error));
      process.exitCode = 1;
    });
  }
}
