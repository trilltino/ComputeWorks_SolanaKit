// npm run example:balance -- <ADDRESS>
// SOL and token balances on devnet (or SOLANA_RPC_URL). No model, no wallet.
import { getSolBalance, getTokenBalances } from '../../src/solana/balances.ts';
import { createRpc } from '../../src/solana/rpc.ts';

const owner = process.argv[2];
if (!owner) {
  console.error('Usage: npm run example:balance -- <ADDRESS>');
  process.exit(1);
}
try {
  const rpc = createRpc();
  console.log(JSON.stringify({ sol: await getSolBalance(rpc, owner), tokens: await getTokenBalances(rpc, owner) }, null, 2));
} catch (error) {
  console.error('Balance lookup failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
}
