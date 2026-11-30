// npm run example:balance -- <ADDRESS>
// SOL, SPL Token and Token-2022 balances on devnet, or on SOLANA_RPC_URL. No model, no wallet.
import { createRpc, getSolBalance, getTokenBalances, safeErrorMessage } from '../../src/solana/index.ts';

const owner = process.argv[2];
if (!owner) {
  console.error('Usage: npm run example:balance -- <ADDRESS>');
  process.exitCode = 1;
} else {
  try {
    const rpc = createRpc(process.env.SOLANA_RPC_URL);
    const [sol, tokens] = await Promise.all([getSolBalance(rpc, owner), getTokenBalances(rpc, owner)]);
    console.log(JSON.stringify({ sol, tokens }, null, 2));
  } catch (error) {
    console.error('Balance lookup failed:', safeErrorMessage(error));
    process.exitCode = 1;
  }
}
