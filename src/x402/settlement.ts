// Independent check of an x402 settlement reported by a server. It trusts the RPC
// node's answer and nothing the merchant said. It establishes that a specific payment
// executed on-chain; it says nothing about whether the resource was correct, or about
// any policy the payment was supposed to follow.
import { getBase58Decoder, isSignature, type Address } from '@solana/kit';
import { decodeWireTransaction, type DecodedTransaction } from '../solana/message.ts';
import {
  accountData,
  bigintJson,
  decodeBase64,
  deadline,
  parseAddress,
  parseAmount,
  type CallOptions,
  type SolanaRpc,
} from '../solana/rpc.ts';
import { exactPaymentProblems } from './exact.ts';

export interface SettlementExpectation {
  payer: string;
  payTo: string;
  asset: string;
  /** Exact amount in base units. */
  amount: string;
  /**
   * The base64 transaction the buyer signed (PurchaseResult.signedTransaction). With
   * it, the on-chain transaction must be that exact message; without it, any
   * transaction with the same single transfer is accepted.
   */
  signedTransaction?: string;
}

export interface SettlementCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SettlementVerification {
  verified: boolean;
  /** 'confirmed' can still be rolled back by a fork; 'finalized' cannot. */
  commitment: 'confirmed' | 'finalized';
  checks: SettlementCheck[];
}

export async function verifySettlement(
  rpc: SolanaRpc,
  signature: unknown,
  expected: SettlementExpectation,
  opts: CallOptions & { commitment?: 'confirmed' | 'finalized' } = {},
): Promise<SettlementVerification> {
  if (typeof signature !== 'string' || !isSignature(signature)) {
    throw new TypeError('invalid transaction signature');
  }
  const payer = parseAddress(expected.payer, 'payer');
  const payTo = parseAddress(expected.payTo, 'payTo');
  const asset = parseAddress(expected.asset, 'asset');
  const amount = parseAmount(expected.amount, 'amount', { positive: true });
  const signed =
    expected.signedTransaction === undefined
      ? null
      : decodeWireTransaction(decodeBase64(expected.signedTransaction, 'signedTransaction'));
  const commitment = opts.commitment ?? 'finalized';

  const checks: SettlementCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const result = (): SettlementVerification => ({
    verified: checks.length > 0 && checks.every((c) => c.ok),
    commitment,
    checks,
  });

  const tx = await rpc
    .getTransaction(signature, { commitment, encoding: 'base64', maxSupportedTransactionVersion: 1 })
    .send({ abortSignal: deadline(opts) });
  if (!tx) {
    add('transaction found', false, `not found at ${commitment} commitment`);
    return result();
  }
  add('transaction found', true, `slot ${tx.slot}`);

  const meta = tx.meta;
  if (!meta) {
    add('transaction succeeded', false, 'no status metadata');
    return result();
  }
  if (meta.err !== null) {
    add('transaction succeeded', false, JSON.stringify(meta.err, bigintJson));
    return result();
  }
  add('transaction succeeded', true, 'executed without error');

  let onChain: DecodedTransaction;
  try {
    onChain = decodeWireTransaction(accountData(tx.transaction, 'transaction'));
  } catch (error) {
    add('transaction decodes', false, error instanceof Error ? error.message : 'undecodable');
    return result();
  }

  const feePayer = onChain.message.staticAccounts[0] as Address;
  const feePayerSignature = onChain.signatures[feePayer];
  add(
    'signature identifies this transaction',
    !!feePayerSignature && getBase58Decoder().decode(feePayerSignature) === signature,
    'first signature of the returned transaction',
  );

  if (signed) {
    const sameMessage = Buffer.compare(onChain.messageBytes, signed.messageBytes) === 0;
    const landedBuyerSignature = onChain.signatures[payer];
    const signedBuyerSignature = signed.signatures[payer];
    const sameBuyerSignature =
      !!landedBuyerSignature &&
      !!signedBuyerSignature &&
      Buffer.compare(landedBuyerSignature, signedBuyerSignature) === 0;
    let detail = 'same message and buyer signature';
    if (!sameMessage) detail = 'message differs';
    else if (!sameBuyerSignature) detail = 'buyer signature differs';
    add('is the transaction the buyer signed', sameMessage && sameBuyerSignature, detail);
  }

  const problems = await exactPaymentProblems(onChain.message, { payer, payTo, asset, amount });
  add(
    'single exact transfer',
    problems.length === 0,
    problems.length > 0 ? problems.join('; ') : `TransferChecked of ${amount} to the recipient`,
  );

  const pre = meta.preTokenBalances;
  const post = meta.postTokenBalances;
  if (!pre || !post) {
    add('token balance metadata present', false, 'the RPC returned no pre or post token balances');
    return result();
  }
  add('token balance metadata present', true, 'pre and post token balances');

  const received = tokenDelta(pre, post, payTo, asset);
  const sent = tokenDelta(pre, post, payer, asset);
  add(
    'recipient balance rose by amount',
    received === amount,
    received === null ? 'no balance entry for the recipient' : `delta ${received}, expected ${amount}`,
  );
  add(
    'buyer balance fell by amount',
    sent === -amount,
    sent === null ? 'no balance entry for the buyer' : `delta ${sent}, expected -${amount}`,
  );
  return result();
}

interface TokenBalanceEntry {
  owner?: string;
  mint: string;
  uiTokenAmount: { amount: string };
}

/** Net change of `owner`'s balance of `mint`, or null when the owner has no post-balance entry. */
function tokenDelta(
  pre: readonly TokenBalanceEntry[],
  post: readonly TokenBalanceEntry[],
  owner: string,
  mint: string,
): bigint | null {
  const amounts = (list: readonly TokenBalanceEntry[]) =>
    list.filter((b) => b.owner === owner && b.mint === mint).map((b) => BigInt(b.uiTokenAmount.amount));
  const after = amounts(post);
  if (after.length === 0) return null;
  const sum = (values: bigint[]) => values.reduce((total, v) => total + v, 0n);
  return sum(after) - sum(amounts(pre));
}
