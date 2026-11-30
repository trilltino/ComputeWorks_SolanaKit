// npm run starter
// Offline starter: a deterministic fixture stands in for a model-proposed tool call.
// It demonstrates the complete tool boundary without a model key, RPC, wallet or hardware.
// The fixture is not model inference. Replace this tool's run function with your business logic,
// then choose explicitly which tools your application registers.
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { formatUnits, parseAmount, safeErrorMessage } from '../../solana/index.ts';
import { createRegistry, defineTool, runTool } from '../../tools/index.ts';

export const formatLamportsTool = defineTool({
  name: 'format_lamports',
  description: 'Format an exact integer number of lamports as SOL.',
  input: z.strictObject({
    lamports: z
      .string()
      .max(20)
      .regex(/^(0|[1-9][0-9]*)$/)
      .describe('Unsigned integer lamports'),
  }),
  run: ({ lamports }) => {
    const amount = parseAmount(lamports, 'lamports');
    return { lamports: amount.toString(), sol: formatUnits(amount, 9) };
  },
});

export const OFFLINE_PROPOSED_CALL = Object.freeze({
  name: 'format_lamports',
  arguments: '{"lamports":"1500000000"}',
});

async function main() {
  const registry = createRegistry([formatLamportsTool]);
  console.log('Deterministic offline fixture (not model inference):');
  console.log(JSON.stringify(OFFLINE_PROPOSED_CALL, null, 2));
  console.log('Tool definition exposed to a model:');
  console.log(JSON.stringify(registry.definitions[0], null, 2));
  const result = await runTool(registry, OFFLINE_PROPOSED_CALL.name, OFFLINE_PROPOSED_CALL.arguments, {});
  console.log('Validated result:');
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error('Starter failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
