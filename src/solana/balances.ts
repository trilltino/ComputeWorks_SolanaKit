// Read-only balance tools. Adapted from CoralOS packages/solana-agent-tools/src/balances.ts
// (MIT, Solana Foundation): moved from web3.js to Solana Kit, amounts kept as exact
// integer strings (the original returned `sol` as a float), Token-2022 added, and
// RPC responses validated at runtime instead of trusted.
import { address, type Commitment } from '@solana/kit';
import { formatUnits, isRecord, parseAddress, parseBaseUnits, DEFAULT_TIMEOUT_MS, type SolanaRpc } from './rpc.ts';

export const TOKEN_PROGRAMS = {
  'spl-token': address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'),
  'spl-token-2022': address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'),
} as const;
export type TokenProgramName = keyof typeof TOKEN_PROGRAMS;

export interface ReadOptions { commitment?: Commitment; timeoutMs?: number }

export interface SolBalance { address: string; lamports: string; sol: string; slot: string }

export async function getSolBalance(rpc: SolanaRpc, owner: unknown, opts: ReadOptions = {}): Promise<SolBalance> {
  const wallet = parseAddress(owner);
  const { context, value } = await rpc.getBalance(wallet, { commitment: opts.commitment ?? 'confirmed' })
    .send({ abortSignal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS) });
  return { address: wallet, lamports: value.toString(), sol: formatUnits(value, 9), slot: context.slot.toString() };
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
  /** The RPC's display amount. For Token-2022 interest-bearing or scaled-UI mints it includes the mint's multiplier, so it can differ from `units`. */
  rpcUiAmountString: string;
}

export interface TokenBalances { owner: string; slot: string; accounts: TokenBalance[] }

/** Parse one jsonParsed token account; throws if the RPC returned an unexpected shape. */
export function parseTokenAccount(entry: unknown, program: TokenProgramName, owner: string): TokenBalance {
  if (!isRecord(entry) || !isRecord(entry.account) || !isRecord(entry.account.data)) throw new Error('Unexpected token account shape');
  const parsed = entry.account.data.parsed;
  if (!isRecord(parsed) || parsed.type !== 'account' || !isRecord(parsed.info) || !isRecord(parsed.info.tokenAmount)) {
    throw new Error('Token account is not jsonParsed');
  }
  const { info } = parsed;
  const tokenAmount = parsed.info.tokenAmount;
  const decimals = tokenAmount.decimals;
  if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error('Invalid token decimals');
  if (parseAddress(info.owner, 'token account owner') !== owner) throw new Error('Token account owner does not match the request');
  if (typeof tokenAmount.uiAmountString !== 'string') throw new Error('Missing uiAmountString');
  const amount = parseBaseUnits(tokenAmount.amount, 'token amount');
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

/** SPL Token and Token-2022 accounts owned by `owner`. Two RPC calls; `slot` is the older of the two. */
export async function getTokenBalances(rpc: SolanaRpc, owner: unknown, opts: ReadOptions = {}): Promise<TokenBalances> {
  const wallet = parseAddress(owner, 'owner');
  const abortSignal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const accounts: TokenBalance[] = [];
  let slot: bigint | undefined;
  for (const [program, programId] of Object.entries(TOKEN_PROGRAMS) as [TokenProgramName, typeof TOKEN_PROGRAMS[TokenProgramName]][]) {
    const response = await rpc.getTokenAccountsByOwner(wallet, { programId }, { encoding: 'jsonParsed', commitment: opts.commitment ?? 'confirmed' })
      .send({ abortSignal });
    slot = slot === undefined || response.context.slot < slot ? response.context.slot : slot;
    for (const entry of response.value as unknown[]) accounts.push(parseTokenAccount(entry, program, wallet));
  }
  return { owner: wallet, slot: String(slot), accounts };
}
