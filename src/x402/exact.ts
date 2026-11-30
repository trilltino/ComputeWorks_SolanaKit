// Checks that a Solana transaction message is exactly one x402 "exact" payment: a
// single TransferChecked of `amount` of `asset` from the payer's associated token
// account to the recipient's, alongside only compute-budget and memo instructions.
// That is what the official @x402/svm exact client builds (2.32.0); anything else,
// including transfers made through other programs, is reported as a problem.
import { address, getAddressEncoder, getProgramDerivedAddress, type Address } from '@solana/kit';
import { TOKEN_PROGRAMS } from '../solana/balances.ts';
import { isSignerIndex, type CompiledInstruction, type CompiledMessage } from '../solana/message.ts';

const ASSOCIATED_TOKEN_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const COMPUTE_BUDGET_PROGRAM = address('ComputeBudget111111111111111111111111111111');
export const MEMO_PROGRAM = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const TRANSFER_CHECKED = 12;
const TOKEN_PROGRAM_IDS: ReadonlySet<Address> = new Set(Object.values(TOKEN_PROGRAMS));

export async function associatedTokenAddress(
  owner: Address,
  mint: Address,
  tokenProgram: Address,
): Promise<Address> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)],
  });
  return pda;
}

export interface ExactPayment {
  payer: Address;
  payTo: Address;
  asset: Address;
  amount: bigint;
  /** When given, the message's fee payer must be this address. */
  feePayer?: Address;
}

/** Every way the message differs from the expected payment. An empty list means it matches. */
export async function exactPaymentProblems(
  message: CompiledMessage,
  expected: ExactPayment,
): Promise<string[]> {
  if (message.lookupAccountCount > 0) {
    return ['the transaction uses address lookup tables, which this check does not resolve'];
  }
  const keys = message.staticAccounts;
  const problems: string[] = [];
  const feePayer = keys[0];
  if (expected.feePayer !== undefined && feePayer !== expected.feePayer) {
    problems.push(`fee payer ${feePayer} is not ${expected.feePayer}`);
  }
  if (feePayer === expected.payer) problems.push('the buyer pays the transaction fee');

  const tokenInstructions: CompiledInstruction[] = [];
  message.instructions.forEach((ix, i) => {
    const program = keys[ix.programIndex];
    const isBudget = program === COMPUTE_BUDGET_PROGRAM;
    const isMemo = program === MEMO_PROGRAM && ix.accountIndices.length === 0;
    if (isBudget || isMemo) return;
    if (program !== undefined && TOKEN_PROGRAM_IDS.has(program)) tokenInstructions.push(ix);
    else problems.push(`instruction ${i} calls unexpected program ${program ?? '(missing)'}`);
  });
  const [ix, ...others] = tokenInstructions;
  if (!ix || others.length > 0) {
    return [...problems, `expected exactly one token instruction, found ${tokenInstructions.length}`];
  }
  if (ix.data.length !== 10 || ix.data[0] !== TRANSFER_CHECKED || ix.accountIndices.length !== 4) {
    return [...problems, 'the token instruction is not a single-authority TransferChecked'];
  }
  // Static keys only (lookup tables were refused above), so every index resolves.
  const account = (position: number) => keys[ix.accountIndices[position] as number] as Address;
  const tokenProgram = keys[ix.programIndex] as Address;
  const source = account(0);
  const mint = account(1);
  const destination = account(2);
  const authority = account(3);
  const amount = new DataView(ix.data.buffer, ix.data.byteOffset + 1, 8).getBigUint64(0, true);
  const [payerAccount, payToAccount] = await Promise.all([
    associatedTokenAddress(expected.payer, expected.asset, tokenProgram),
    associatedTokenAddress(expected.payTo, expected.asset, tokenProgram),
  ]);
  if (mint !== expected.asset) problems.push(`mint ${mint} is not ${expected.asset}`);
  if (authority !== expected.payer) problems.push(`transfer authority ${authority} is not the buyer`);
  if (!isSignerIndex(message, ix.accountIndices[3] as number)) {
    problems.push('the transfer authority does not sign the transaction');
  }
  if (source !== payerAccount) problems.push("source is not the buyer's associated token account");
  if (destination !== payToAccount) {
    problems.push("destination is not the recipient's associated token account");
  }
  if (amount !== expected.amount) problems.push(`amount ${amount} is not ${expected.amount}`);
  return problems;
}
