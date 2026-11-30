// npm run example:agent-kit -- <ADDRESS> [<TOKEN_MINT>]
// Registers one Solana Agent Kit action, BALANCE_ACTION from @solana-agent-kit/plugin-token, next
// to this kit's read-only Solana tools and runs it once, as a model would propose it. No model.
// Agent Kit is optional and not a dependency of this kit. Install it first (268 more packages):
//   npm install --no-save --ignore-scripts solana-agent-kit@2.0.10 @solana-agent-kit/plugin-token@2.0.9 @solana/web3.js@1.99.0
// (`npm ci` removes them again.) The agent's wallet holds no key: <ADDRESS> is only read, and any
// action that tries to sign or send fails. Devnet by default, or SOLANA_RPC_URL.
import { createRequire } from 'node:module';
import { z } from 'zod';
import {
  createRpc,
  parseAddress,
  parseHttpUrl,
  safeErrorMessage,
  DEVNET_RPC_URL,
} from '../../solana/index.ts';
import { agentKitTool, createReadOnlyAgentKitWallet } from '../../tools/agent-kit.ts';
import { createRegistry, runTool } from '../../tools/index.ts';
import { READ_ONLY_SOLANA_TOOLS } from '../../tools/solana.ts';

const INSTALL =
  'npm install --no-save --ignore-scripts solana-agent-kit@2.0.10 @solana-agent-kit/plugin-token@2.0.9 @solana/web3.js@1.99.0';
// The CommonJS builds: plugin-token 2.0.9's ES module build fails to import under Node.
const load = createRequire(import.meta.url);

/** Untyped on purpose: this kit does not depend on Agent Kit, and agentKitTool validates what it gets. */
function optional(name: string) {
  try {
    return load(name);
  } catch {
    throw new Error(`${name} is not installed. Run: ${INSTALL}`);
  }
}

async function main(owner: string, mint: string | undefined) {
  const rpcUrl = parseHttpUrl(process.env.SOLANA_RPC_URL || DEVNET_RPC_URL, 'SOLANA_RPC_URL').href;
  const { SolanaAgentKit } = optional('solana-agent-kit');
  const { PublicKey } = optional('@solana/web3.js');
  const tokenPlugin = optional('@solana-agent-kit/plugin-token').default;

  const wallet = createReadOnlyAgentKitWallet(new PublicKey(parseAddress(owner, 'address')));
  const agent = new SolanaAgentKit(wallet, rpcUrl, {}).use(tokenPlugin);
  const balance = agentKitTool({
    agent,
    action: agent.actions.find((action: { name?: unknown }) => action.name === 'BALANCE_ACTION'),
    name: 'agent_kit_balance',
    effect: 'read',
    input: z.strictObject({
      tokenAddress: z.string().max(64).optional().describe('SPL mint address; omit for SOL'),
    }),
  });

  const registry = createRegistry([...READ_ONLY_SOLANA_TOOLS, balance]);
  console.log(
    JSON.stringify(
      registry.definitions.find((definition) => definition.name === balance.name),
      null,
      2,
    ),
  );
  const call = JSON.stringify(mint ? { tokenAddress: mint } : {});
  const result = await runTool(registry, balance.name, call, { rpc: createRpc(rpcUrl) });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

const [owner, mint] = process.argv.slice(2);
if (!owner) {
  console.error('Usage: npm run example:agent-kit -- <ADDRESS> [<TOKEN_MINT>]');
  process.exitCode = 1;
} else {
  await main(owner, mint).catch((error: unknown) => {
    console.error('Agent Kit example failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
