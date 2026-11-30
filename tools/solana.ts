// Read-only Solana tools for the registry. Nothing here signs, pays or holds a key.
// The context is built once per session: one RPC client shared by every call.
import { z } from 'zod';
import { getSolBalance, getTokenBalances } from '../solana/balances.ts';
import { getTokenPrice } from '../solana/jupiter.ts';
import { getOraclePrice } from '../solana/pyth.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import { defineTool, type Tool } from './registry.ts';

export interface SolanaToolContext {
  rpc: SolanaRpc;
  /** Optional: raises Jupiter's keyless rate limit for get_token_price. */
  jupiterApiKey?: string;
}

/** Token accounts returned to the model per call; the total is always reported. */
export const MAX_TOKEN_ACCOUNTS_FOR_MODEL = 20;

const solanaAddress = z.string().max(64);

const getSolBalanceTool = defineTool({
  name: 'get_sol_balance',
  description:
    'SOL balance of a Solana address on the configured cluster (devnet by default), as exact lamports and SOL.',
  input: z.strictObject({ address: solanaAddress.describe('Base58 Solana address') }),
  run: ({ address }, context: SolanaToolContext & { signal: AbortSignal }) =>
    getSolBalance(context.rpc, address, { signal: context.signal }),
});

const getTokenBalancesTool = defineTool({
  name: 'get_token_balances',
  description: `SPL Token and Token-2022 balances owned by a Solana address. Returns at most ${MAX_TOKEN_ACCOUNTS_FOR_MODEL} accounts; "truncated" says whether there were more.`,
  input: z.strictObject({ owner: solanaAddress.describe('Base58 Solana address of the owner') }),
  run: async ({ owner }, context: SolanaToolContext & { signal: AbortSignal }) => {
    const balances = await getTokenBalances(context.rpc, owner, { signal: context.signal });
    // Truncation happens here, at the model boundary; getTokenBalances itself returns everything.
    return {
      ...balances,
      totalAccounts: balances.accounts.length,
      truncated: balances.accounts.length > MAX_TOKEN_ACCOUNTS_FOR_MODEL,
      accounts: balances.accounts.slice(0, MAX_TOKEN_ACCOUNTS_FOR_MODEL),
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
  run: ({ feed }, context: SolanaToolContext & { signal: AbortSignal }) =>
    getOraclePrice(context.rpc, feed, { signal: context.signal }),
});

const getTokenPriceTool = defineTool({
  name: 'get_token_price',
  description:
    'USD price of a Solana mainnet token mint from Jupiter Price API V3. A market reference with no publish time or confidence.',
  input: z.strictObject({ mint: solanaAddress.describe('Base58 mainnet mint address') }),
  run: ({ mint }, context: SolanaToolContext & { signal: AbortSignal }) =>
    getTokenPrice(mint, {
      signal: context.signal,
      ...(context.jupiterApiKey ? { apiKey: context.jupiterApiKey } : {}),
    }),
});

export const READ_ONLY_SOLANA_TOOLS: readonly Tool<SolanaToolContext>[] = Object.freeze([
  getSolBalanceTool,
  getTokenBalancesTool,
  getOraclePriceTool,
  getTokenPriceTool,
]);
