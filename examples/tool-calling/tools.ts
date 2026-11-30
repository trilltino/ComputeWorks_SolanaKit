// The read-only tools offered to the model. The model only proposes calls; runTool
// validates the arguments and runs the real function. Nothing here signs or pays.
import { getSolBalance, getTokenBalances } from '../../src/solana/balances.ts';
import { getOraclePrice, getTokenPrice } from '../../src/solana/prices.ts';
import { createRpc, isRecord, type SolanaRpc } from '../../src/solana/rpc.ts';

export interface ToolDeps { rpc: SolanaRpc }

interface Tool {
  description: string;
  /** One required string argument per entry: name -> description. */
  args: Record<string, string>;
  run(args: Record<string, string>, deps: ToolDeps): Promise<unknown>;
}

export const TOOLS: Record<string, Tool> = {
  get_sol_balance: {
    description: 'SOL balance of a Solana devnet address (lamports and SOL, exact).',
    args: { address: 'Base58 Solana address' },
    run: (a, d) => getSolBalance(d.rpc, a.address),
  },
  get_token_balances: {
    description: 'SPL Token and Token-2022 balances owned by a Solana devnet address.',
    args: { owner: 'Base58 Solana address of the owner' },
    run: (a, d) => getTokenBalances(d.rpc, a.owner),
  },
  get_oracle_price: {
    description: 'Latest Pyth oracle price from the on-chain push feed, with confidence and publish time. Fails if stale.',
    args: { feed: 'SOL/USD, BTC/USD, ETH/USD, USDC/USD, or a 32-byte hex Pyth feed id' },
    run: (a, d) => getOraclePrice(d.rpc, a.feed),
  },
  get_token_price: {
    description: 'USD price of a Solana mainnet token mint from Jupiter Price API V3 (no publish time).',
    args: { mint: 'Base58 mainnet mint address' },
    run: (a) => getTokenPrice(a.mint),
  },
};

/** OpenAI-style function definitions with strict schemas. */
export function toolDefinitions() {
  return Object.entries(TOOLS).map(([name, tool]) => ({
    type: 'function' as const,
    function: {
      name,
      description: tool.description,
      strict: true,
      parameters: {
        type: 'object',
        properties: Object.fromEntries(Object.entries(tool.args).map(([k, description]) => [k, { type: 'string', description }])),
        required: Object.keys(tool.args),
        additionalProperties: false,
      },
    },
  }));
}

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string };

/** Never throws: malformed or failing calls come back as an error result for the model. */
export async function runTool(name: string, rawArguments: string, deps: ToolDeps = { rpc: createRpc() }): Promise<ToolResult> {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
  if (!tool) return { ok: false, error: `unknown tool ${JSON.stringify(name.slice(0, 64))}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return { ok: false, error: 'arguments are not valid JSON' };
  }
  const expected = Object.keys(tool.args);
  if (!isRecord(parsed) || Object.keys(parsed).length !== expected.length ||
      !expected.every((k) => Object.hasOwn(parsed, k) && typeof parsed[k] === 'string')) {
    return { ok: false, error: `expected exactly these string arguments: ${expected.join(', ')}` };
  }
  try {
    return { ok: true, result: await tool.run(parsed as Record<string, string>, deps) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'tool failed' };
  }
}
