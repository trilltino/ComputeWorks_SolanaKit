// npm run example:price -- SOL/USD          Pyth push feed via Solana RPC (devnet by default)
// npm run example:price -- <MAINNET_MINT>   Jupiter Price API V3 (mainnet market price)
import { getOraclePrice, getTokenPrice, parseFeedId } from '../../src/solana/prices.ts';
import { createRpc } from '../../src/solana/rpc.ts';

const input = process.argv[2];
if (!input) {
  console.error('Usage: npm run example:price -- <SOL/USD | BTC/USD | ETH/USD | USDC/USD | feed id | mint>');
  process.exit(1);
}
let isFeed = true;
try { parseFeedId(input); } catch { isFeed = false; }
try {
  const price = isFeed ? await getOraclePrice(createRpc(), input) : await getTokenPrice(input);
  console.log(JSON.stringify(price, null, 2));
} catch (error) {
  console.error('Price lookup failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
}
