// npm run example:price -- SOL/USD          Pyth push feed via Solana RPC (devnet by default)
// npm run example:price -- <MAINNET_MINT>   Jupiter Price API V3: a mainnet market price
import {
  createRpc,
  getOraclePrice,
  getTokenPrice,
  parseFeedId,
  safeErrorMessage,
} from '../../src/solana/index.ts';

const input = process.argv[2];
if (!input) {
  console.error('Usage: npm run example:price -- <SOL/USD | BTC/USD | ETH/USD | USDC/USD | feed id | mint>');
  process.exitCode = 1;
} else {
  let isFeed = true;
  try {
    parseFeedId(input);
  } catch {
    isFeed = false;
  }
  try {
    const apiKey = process.env.JUPITER_API_KEY;
    const price = isFeed
      ? await getOraclePrice(createRpc(process.env.SOLANA_RPC_URL), input)
      : await getTokenPrice(input, apiKey ? { apiKey } : {});
    console.log(JSON.stringify(price, null, 2));
  } catch (error) {
    console.error('Price lookup failed:', safeErrorMessage(error));
    process.exitCode = 1;
  }
}
