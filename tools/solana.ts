// Read-only Solana tools for the registry. Nothing here signs, pays or holds a key.
// The context is built once per session: one RPC client shared by every call.
import { z } from 'zod';
import { getSolBalance, getTokenBalances } from '../solana/balances.ts';
import type { SolanaRpc } from '../solana/rpc.ts';
import { defineTool, type Tool } from './registry.ts';

/** Token accounts returned to the model per call; the total is always reported. */
const MAX_TOKEN_ACCOUNTS_FOR_MODEL = 20;

export interface SolanaToolContext {
  rpc: SolanaRpc;
}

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

export const READ_ONLY_SOLANA_TOOLS: readonly Tool<SolanaToolContext>[] = Object.freeze([
  getSolBalanceTool,
  getTokenBalancesTool,
]);
