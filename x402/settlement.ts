// Independent check that a server-reported x402 settlement is the payment this buyer
// signed. It trusts the RPC node's answer and nothing the merchant said. It establishes
// that a specific payment executed on-chain; it says nothing about whether the resource
// was correct, or about any policy the payment was supposed to follow.
import { getBase58Decoder, isSignature, walkInstructions, type Address } from '@solana/kit';
import {
  decodeRpcTransaction,
  decodeWireTransaction,
  type DecodedRpcTransaction,
} from '../solana/message.ts';
import {
  decodeBase64,
  deadlineSignal,
  jsonBigintReplacer,
  parseAddress,
  parseAmount,
  type CallOptions,
  type SolanaRpc,
} from '../solana/rpc.ts';
import { exactPaymentProblems } from './exact.ts';

export interface SettlementExpectation {
  payer: string;
  recipient: string;
  asset: string;
  /** Exact amount in base units. */
  amount: string;
  /** The base64 transaction the buyer signed (PurchaseResult.signedTransaction). */
  signedTransaction: string;
}

export interface SettlementCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SettlementVerification {
  /** True only if the transaction that executed is exactly the one the buyer signed, and it paid as expected. */
  verified: boolean;
  /** 'confirmed' can still be rolled back by a fork; 'finalized' cannot. */
  commitment: 'confirmed' | 'finalized';
  checks: SettlementCheck[];
}

export async function verifySettlement(
  rpc: SolanaRpc,
  signature: unknown,
  expected: SettlementExpectation,
  options: CallOptions & { commitment?: 'confirmed' | 'finalized' } = {},
): Promise<SettlementVerification> {
  if (typeof signature !== 'string' || !isSignature(signature)) {
    throw new TypeError('invalid transaction signature');
  }
  const payer = parseAddress(expected.payer, 'payer');
  const recipient = parseAddress(expected.recipient, 'recipient');
  const asset = parseAddress(expected.asset, 'asset');
  const amount = parseAmount(expected.amount, 'amount', { positive: true });
  const signed = decodeWireTransaction(decodeBase64(expected.signedTransaction, 'signedTransaction'));
  const commitment = options.commitment ?? 'finalized';

  const checks: SettlementCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const result = (): SettlementVerification => ({
    verified: checks.length > 0 && checks.every((check) => check.ok),
    commitment,
    checks,
  });

  const response = await rpc
    .getTransaction(signature, { commitment, encoding: 'base64', maxSupportedTransactionVersion: 1 })
    .send({ abortSignal: deadlineSignal(options) });
  if (!response) {
    add('transaction found', false, `not found at ${commitment} commitment`);
    return result();
  }
  add('transaction found', true, `slot ${response.slot}`);

  const meta = response.meta;
  if (!meta) {
    add('transaction succeeded', false, 'no status metadata');
    return result();
  }
  if (meta.err !== null) {
    add('transaction succeeded', false, JSON.stringify(meta.err, jsonBigintReplacer));
    return result();
  }
  add('transaction succeeded', true, 'executed without error');

  let landed: DecodedRpcTransaction;
  try {
    landed = decodeRpcTransaction(response);
  } catch (error) {
    add('transaction decodes', false, error instanceof Error ? error.message : 'undecodable');
    return result();
  }

  const feePayer = landed.message.staticAccounts[0] as Address;
  const feePayerSignature = landed.signatures[feePayer];
  add(
    'signature identifies this transaction',
    !!feePayerSignature && getBase58Decoder().decode(feePayerSignature) === signature,
    'first signature of the returned transaction',
  );

  const sameMessage = Buffer.compare(landed.messageBytes, signed.messageBytes) === 0;
  const landedBuyerSignature = landed.signatures[payer];
  const signedBuyerSignature = signed.signatures[payer];
  const sameBuyerSignature =
    !!landedBuyerSignature &&
    !!signedBuyerSignature &&
    Buffer.compare(landedBuyerSignature, signedBuyerSignature) === 0;
  let bindingDetail = 'same message bytes and buyer signature';
  if (!sameMessage) bindingDetail = 'message differs';
  else if (!sameBuyerSignature) bindingDetail = 'buyer signature differs or is missing';
  add('is the transaction the buyer signed', sameMessage && sameBuyerSignature, bindingDetail);

  const problems = await exactPaymentProblems(landed.message, { payer, recipient, asset, amount });
  add(
    'single exact transfer',
    problems.length === 0,
    problems.length > 0 ? problems.join('; ') : `TransferChecked of ${amount} to the recipient`,
  );

  // None of the allowed programs (token, compute budget, memo) invokes another program, so
  // any inner instruction means something else ran, for example a transfer hook.
  const traced = walkInstructions({
    compiledMessage: landed.compiledMessage,
    loadedAddresses: landed.loadedAddresses,
    meta,
  });
  const innerCount = traced.filter((instruction) => instruction.trace.kind === 'inner').length;
  add('no cross-program invocations', innerCount === 0, `${innerCount} inner instructions`);

  const preBalances = meta.preTokenBalances;
  const postBalances = meta.postTokenBalances;
  if (!preBalances || !postBalances) {
    add('token balance metadata present', false, 'the RPC returned no pre or post token balances');
    return result();
  }
  add('token balance metadata present', true, 'pre and post token balances');

  const received = tokenDelta(preBalances, postBalances, recipient, asset);
  const sent = tokenDelta(preBalances, postBalances, payer, asset);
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
  preBalances: readonly TokenBalanceEntry[],
  postBalances: readonly TokenBalanceEntry[],
  owner: string,
  mint: string,
): bigint | null {
  const amounts = (balances: readonly TokenBalanceEntry[]) =>
    balances
      .filter((balance) => balance.owner === owner && balance.mint === mint)
      .map((balance) => BigInt(balance.uiTokenAmount.amount));
  const after = amounts(postBalances);
  if (after.length === 0) return null;
  const sum = (values: bigint[]) => values.reduce((total, value) => total + value, 0n);
  return sum(after) - sum(amounts(preBalances));
}
