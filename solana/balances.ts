// Read-only SOL and token balances. Adapted from the author's CoralOS
// solana-agent-tools balances (MIT); rewritten for Solana Kit.
import { address } from '@solana/kit';
import {
  deadlineSignal,
  formatUnits,
  isRecord,
  parseAddress,
  parseAmount,
  type ReadOptions,
  type SolanaRpc,
} from './rpc.ts';

export const TOKEN_PROGRAMS = {
  'spl-token': address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  'spl-token-2022': address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
} as const;
export type TokenProgramName = keyof typeof TOKEN_PROGRAMS;

export interface SolBalance {
  address: string;
  lamports: string;
  sol: string;
  slot: string;
}

export async function getSolBalance(
  rpc: SolanaRpc,
  owner: unknown,
  options: ReadOptions = {},
): Promise<SolBalance> {
  const wallet = parseAddress(owner);
  const { context, value } = await rpc
    .getBalance(wallet, { commitment: options.commitment ?? 'confirmed' })
    .send({ abortSignal: deadlineSignal(options) });
  return {
    address: wallet,
    lamports: value.toString(),
    sol: formatUnits(parseAmount(value, 'lamports'), 9),
    slot: context.slot.toString(),
  };
}

export interface TokenBalance {
  account: string;
  mint: string;
  program: TokenProgramName;
  /** Exact balance in the mint's base units. */
  amount: string;
  decimals: number;
  /** `amount` shifted by `decimals`, computed exactly. */
  units: string;
  /**
   * The RPC's display amount. For Token-2022 interest-bearing or scaled-UI-amount
   * mints it applies the mint's multiplier, so it can differ from `units`.
   */
  rpcUiAmountString: string;
}

export interface TokenBalances {
  owner: string;
  /**
   * Context slot of each program's query. The two queries run concurrently and are
   * not one atomic snapshot.
   */
  slots: Record<TokenProgramName, string>;
  /** Every account, ordered by program, then mint, then account address. Never truncated. */
  accounts: TokenBalance[];
}

/** Validate one jsonParsed token account from getTokenAccountsByOwner. */
function parseTokenAccount(entry: unknown, program: TokenProgramName, owner: string): TokenBalance {
  if (!isRecord(entry) || !isRecord(entry.account) || !isRecord(entry.account.data)) {
    throw new Error('Unexpected token account shape');
  }
  const { account } = entry;
  const data = entry.account.data;
  if (account.owner !== TOKEN_PROGRAMS[program] || data.program !== program) {
    throw new Error(`Token account is not owned by ${program}`);
  }
  const parsed = data.parsed;
  if (
    !isRecord(parsed) ||
    parsed.type !== 'account' ||
    !isRecord(parsed.info) ||
    !isRecord(parsed.info.tokenAmount)
  ) {
    throw new Error('Token account is not jsonParsed');
  }
  const { info } = parsed;
  const tokenAmount = parsed.info.tokenAmount;
  const decimals = tokenAmount.decimals;
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) {
    throw new Error('Invalid token decimals');
  }
  if (parseAddress(info.owner, 'token account owner') !== owner) {
    throw new Error('Token account owner does not match the request');
  }
  if (typeof tokenAmount.uiAmountString !== 'string') throw new Error('Missing uiAmountString');
  const amount = parseAmount(tokenAmount.amount, 'token amount');
  return {
    account: parseAddress(entry.pubkey, 'token account'),
    mint: parseAddress(info.mint, 'mint'),
    program,
    amount: amount.toString(),
    decimals,
    units: formatUnits(amount, decimals),
    rpcUiAmountString: tokenAmount.uiAmountString,
  };
}

/** SPL Token and Token-2022 accounts owned by `owner`: two concurrent RPC calls with one deadline. */
export async function getTokenBalances(
  rpc: SolanaRpc,
  owner: unknown,
  options: ReadOptions = {},
): Promise<TokenBalances> {
  const wallet = parseAddress(owner, 'owner');
  const failed = new AbortController();
  const abortSignal = AbortSignal.any([deadlineSignal(options), failed.signal]);
  const programs = Object.keys(TOKEN_PROGRAMS) as TokenProgramName[];
  const query = async (program: TokenProgramName) => {
    const { context, value } = await rpc
      .getTokenAccountsByOwner(
        wallet,
        { programId: TOKEN_PROGRAMS[program] },
        { encoding: 'jsonParsed', commitment: options.commitment ?? 'confirmed' },
      )
      .send({ abortSignal });
    const accounts = (value as unknown[]).map((entry) => parseTokenAccount(entry, program, wallet));
    accounts.sort((a, b) => (a.mint === b.mint ? compare(a.account, b.account) : compare(a.mint, b.mint)));
    return { program, slot: context.slot.toString(), accounts };
  };
  let results: Awaited<ReturnType<typeof query>>[];
  try {
    results = await Promise.all(programs.map(query));
  } catch (error) {
    failed.abort(); // stop the other request; a partial result is never returned
    throw error;
  }
  return {
    owner: wallet,
    slots: Object.fromEntries(results.map((r) => [r.program, r.slot])) as Record<TokenProgramName, string>,
    accounts: results.flatMap((r) => r.accounts),
  };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
