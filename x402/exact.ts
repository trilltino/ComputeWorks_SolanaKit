// Checks that a Solana transaction message is exactly one x402 "exact" payment: a
// single TransferChecked of `amount` of `asset` from the payer's associated token account
// to the recipient's, alongside only compute-budget and memo instructions.
//
// That is what the official @x402/svm 2.32.0 exact client builds. The exact SVM spec
// (x402-foundation/x402 specs/schemes/exact/scheme_exact_svm.md) also allows payments made
// through another program by CPI (smart wallets) and multi-payee splits. Signing such a
// transaction safely needs knowledge of that program, so this kit refuses them: a
// transfer through any other program, or any second transfer, is reported as a problem.
import { address, getAddressEncoder, getProgramDerivedAddress, type Address } from '@solana/kit';
import { TOKEN_PROGRAMS } from '../solana/balances.ts';
import { isSignerIndex, type CompiledInstruction, type CompiledMessage } from '../solana/message.ts';

const ASSOCIATED_TOKEN_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
export const COMPUTE_BUDGET_PROGRAM = address('ComputeBudget111111111111111111111111111111');
export const MEMO_PROGRAM = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const TRANSFER_CHECKED = 12;
const TOKEN_PROGRAM_IDS: ReadonlySet<Address> = new Set(Object.values(TOKEN_PROGRAMS));

export interface ExactPayment {
  payer: Address;
  recipient: Address;
  asset: Address;
  amount: bigint;
  /** When given, the message's fee payer must be this address. */
  feePayer?: Address;
}

export async function associatedTokenAddress(
  owner: Address,
  mint: Address,
  tokenProgram: Address,
): Promise<Address> {
  const encoder = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: ASSOCIATED_TOKEN_PROGRAM,
    seeds: [encoder.encode(owner), encoder.encode(tokenProgram), encoder.encode(mint)],
  });
  return pda;
}

/** Every way the message differs from the expected payment. An empty list means it matches. */
export async function exactPaymentProblems(
  message: CompiledMessage,
  expected: ExactPayment,
): Promise<string[]> {
  if (message.lookupAccountCount > 0) {
    return ['the transaction uses address lookup tables, which this check does not resolve'];
  }
  const accountKeys = message.staticAccounts;
  const problems: string[] = [];
  const feePayer = accountKeys[0];
  if (expected.feePayer !== undefined && feePayer !== expected.feePayer) {
    problems.push(`fee payer ${feePayer} is not ${expected.feePayer}`);
  }
  if (feePayer === expected.payer) problems.push('the buyer pays the transaction fee');

  const tokenInstructions: CompiledInstruction[] = [];
  message.instructions.forEach((instruction, index) => {
    const program = accountKeys[instruction.programIndex];
    const isBudget = program === COMPUTE_BUDGET_PROGRAM;
    const isMemo = program === MEMO_PROGRAM && instruction.accountIndices.length === 0;
    if (isBudget || isMemo) return;
    if (program !== undefined && TOKEN_PROGRAM_IDS.has(program)) tokenInstructions.push(instruction);
    else problems.push(`instruction ${index} calls unexpected program ${program ?? '(missing)'}`);
  });

  const [transfer, ...others] = tokenInstructions;
  if (!transfer || others.length > 0) {
    return [...problems, `expected exactly one token instruction, found ${tokenInstructions.length}`];
  }
  if (
    transfer.data.length !== 10 ||
    transfer.data[0] !== TRANSFER_CHECKED ||
    transfer.accountIndices.length !== 4
  ) {
    return [...problems, 'the token instruction is not a single-authority TransferChecked'];
  }
  // Static keys only (lookup tables were refused above), so every index resolves.
  const accountAt = (position: number) => accountKeys[transfer.accountIndices[position] as number] as Address;
  const tokenProgram = accountKeys[transfer.programIndex] as Address;
  const source = accountAt(0);
  const mint = accountAt(1);
  const destination = accountAt(2);
  const authority = accountAt(3);
  const amount = new DataView(transfer.data.buffer, transfer.data.byteOffset + 1, 8).getBigUint64(0, true);
  const [payerTokenAccount, recipientTokenAccount] = await Promise.all([
    associatedTokenAddress(expected.payer, expected.asset, tokenProgram),
    associatedTokenAddress(expected.recipient, expected.asset, tokenProgram),
  ]);

  if (mint !== expected.asset) problems.push(`mint ${mint} is not ${expected.asset}`);
  if (authority !== expected.payer) problems.push(`transfer authority ${authority} is not the buyer`);
  if (!isSignerIndex(message, transfer.accountIndices[3] as number)) {
    problems.push('the transfer authority does not sign the transaction');
  }
  if (source !== payerTokenAccount) problems.push("source is not the buyer's associated token account");
  if (destination !== recipientTokenAccount) {
    problems.push("destination is not the recipient's associated token account");
  }
  if (amount !== expected.amount) problems.push(`amount ${amount} is not ${expected.amount}`);
  return problems;
}
