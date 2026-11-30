// Model tool integration: a small typed registry. One zod schema per tool is the single
// source of truth for runtime validation, the TypeScript input type and the JSON Schema
// the model sees. The model only proposes calls; runTool validates and runs them.
//
// The limits here manage resources for an example. A registry is not a sandbox or a
// permission system: the default tools are read-only, and nothing here signs or pays.
import { z } from 'zod';
import {
  deadline,
  getOraclePrice,
  getSolBalance,
  getTokenBalances,
  getTokenPrice,
  safeErrorMessage,
  type SolanaRpc,
} from '../../src/solana/index.ts';

/** Shared by every call in a session. Build one RPC client per session and pass it here. */
export interface ToolContext {
  rpc: SolanaRpc;
  /** Cancels all calls, for example at the session deadline. */
  signal?: AbortSignal;
  jupiterApiKey?: string;
}

/** What a tool's run() receives: the session context plus this call's own deadline. */
export interface ToolCallContext extends ToolContext {
  signal: AbortSignal;
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  /** Use z.strictObject so unknown arguments are rejected. */
  input: S;
  run(input: z.output<S>, ctx: ToolCallContext): Promise<unknown>;
}

/** Identity function that infers the input type from the schema. */
export const defineTool = <S extends z.ZodType>(tool: Tool<S>): Tool<S> => tool;

export type ToolRegistry = ReadonlyMap<string, Tool>;

export function createRegistry(tools: readonly Tool[]): ToolRegistry {
  const registry = new Map<string, Tool>();
  for (const tool of tools) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name)) {
      throw new TypeError(`invalid tool name ${JSON.stringify(tool.name)}`);
    }
    if (registry.has(tool.name)) throw new TypeError(`duplicate tool ${tool.name}`);
    registry.set(tool.name, Object.freeze({ ...tool }));
  }
  return registry;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Provider-neutral definitions: name, description and JSON Schema of the input. */
export function toolDefinitions(registry: ToolRegistry): ToolDefinition[] {
  return [...registry.values()].map((tool) => {
    const inputSchema = z.toJSONSchema(tool.input) as Record<string, unknown>;
    delete inputSchema.$schema; // providers expect a bare object schema
    return { name: tool.name, description: tool.description, inputSchema };
  });
}

export interface ToolLimits {
  maxArgumentBytes: number;
  maxResultBytes: number;
  timeoutMs: number;
}
const DEFAULT_TOOL_LIMITS: Readonly<ToolLimits> = Object.freeze({
  maxArgumentBytes: 4096,
  maxResultBytes: 16_384,
  timeoutMs: 15_000,
});

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string };

/**
 * Validate and run one model-proposed call. Never throws: unknown tools, bad JSON,
 * invalid arguments, oversized inputs or outputs, timeouts and tool failures all come
 * back as `{ ok: false }` with a message that contains no URLs.
 */
export async function runTool(
  registry: ToolRegistry,
  name: unknown,
  rawArguments: unknown,
  ctx: ToolContext,
  limits: Readonly<ToolLimits> = DEFAULT_TOOL_LIMITS,
): Promise<ToolResult> {
  const tool = typeof name === 'string' ? registry.get(name) : undefined;
  if (!tool) return { ok: false, error: `unknown tool ${JSON.stringify(String(name).slice(0, 64))}` };
  if (typeof rawArguments !== 'string' || Buffer.byteLength(rawArguments) > limits.maxArgumentBytes) {
    return {
      ok: false,
      error: `arguments must be a JSON string of at most ${limits.maxArgumentBytes} bytes`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return { ok: false, error: 'arguments are not valid JSON' };
  }
  const input = tool.input.safeParse(parsed);
  if (!input.success) {
    const issues = input.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(arguments)'}: ${i.message}`);
    return { ok: false, error: `invalid arguments: ${issues.join('; ')}` };
  }
  let signal: AbortSignal | undefined;
  try {
    signal = deadline({ timeoutMs: limits.timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}) });
    signal.throwIfAborted(); // never start a tool in a session that is already cancelled
    const output = await tool.run(input.data, { ...ctx, signal });
    const json = JSON.stringify(output, bigintToString);
    if (json === undefined) return { ok: true, result: null };
    if (Buffer.byteLength(json) > limits.maxResultBytes) {
      return { ok: false, error: `result is larger than ${limits.maxResultBytes} bytes` };
    }
    return { ok: true, result: JSON.parse(json) };
  } catch (error) {
    return {
      ok: false,
      error: signal?.aborted ? 'tool call timed out or was cancelled' : safeErrorMessage(error),
    };
  }
}

const bigintToString = (_key: string, value: unknown) =>
  typeof value === 'bigint' ? value.toString() : value;

// ---------------------------------------------------------------- the default read-only tools

const solanaAddress = z.string().max(64);
export const MAX_TOKEN_ACCOUNTS_FOR_MODEL = 20;

const getSolBalanceTool = defineTool({
  name: 'get_sol_balance',
  description:
    'SOL balance of a Solana address on the configured cluster (devnet by default), as exact lamports and SOL.',
  input: z.strictObject({ address: solanaAddress.describe('Base58 Solana address') }),
  run: ({ address }, ctx) => getSolBalance(ctx.rpc, address, { signal: ctx.signal }),
});

const getTokenBalancesTool = defineTool({
  name: 'get_token_balances',
  description: `SPL Token and Token-2022 balances owned by a Solana address. Returns at most ${MAX_TOKEN_ACCOUNTS_FOR_MODEL} accounts; "truncated" says whether there were more.`,
  input: z.strictObject({ owner: solanaAddress.describe('Base58 Solana address of the owner') }),
  run: async ({ owner }, ctx) => {
    const all = await getTokenBalances(ctx.rpc, owner, { signal: ctx.signal });
    // Truncation happens here, at the model boundary; getTokenBalances itself returns everything.
    return {
      ...all,
      totalAccounts: all.accounts.length,
      truncated: all.accounts.length > MAX_TOKEN_ACCOUNTS_FOR_MODEL,
      accounts: all.accounts.slice(0, MAX_TOKEN_ACCOUNTS_FOR_MODEL),
    };
  },
});

const getOraclePriceTool = defineTool({
  name: 'get_oracle_price',
  description:
    'Latest Pyth oracle price from its on-chain push feed, with confidence, publish time and age. Fails if older than 60 seconds.',
  input: z.strictObject({
    feed: z.string().max(80).describe('SOL/USD, BTC/USD, ETH/USD, USDC/USD, or a 32-byte hex Pyth feed id'),
  }),
  run: ({ feed }, ctx) => getOraclePrice(ctx.rpc, feed, { signal: ctx.signal }),
});

const getTokenPriceTool = defineTool({
  name: 'get_token_price',
  description:
    'USD price of a Solana mainnet token mint from Jupiter Price API V3. A market reference with no publish time or confidence.',
  input: z.strictObject({ mint: solanaAddress.describe('Base58 mainnet mint address') }),
  run: ({ mint }, ctx) =>
    getTokenPrice(mint, { signal: ctx.signal, ...(ctx.jupiterApiKey ? { apiKey: ctx.jupiterApiKey } : {}) }),
});

export const READ_ONLY_TOOLS: readonly Tool[] = Object.freeze([
  getSolBalanceTool,
  getTokenBalancesTool,
  getOraclePriceTool,
  getTokenPriceTool,
]);
