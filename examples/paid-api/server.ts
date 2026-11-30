// npm run example:api
// A local payment-protected API: GET /market-data costs X402_PRICE base units of
// devnet USDC, paid to X402_PAY_TO, verified and settled by an x402 facilitator.
// The resource is synthetic demonstration data, not market information.
import { randomUUID } from 'node:crypto';
import { DEVNET_USDC, SOLANA_DEVNET } from '../../src/x402/client.ts';
import { createPaidApi, httpFacilitator, X402_ORG_FACILITATOR } from '../../src/x402/server.ts';

const payTo = process.env.X402_PAY_TO;
if (!payTo) {
  console.error('Set X402_PAY_TO to the devnet address that receives payments (it needs a devnet USDC token account).');
  process.exit(1);
}
const port = Number(process.env.PORT || 4021);
const facilitatorUrl = process.env.X402_FACILITATOR_URL || X402_ORG_FACILITATOR;
const asset = process.env.X402_ASSET || DEVNET_USDC;
const amount = process.env.X402_PRICE || '1000';

const app = createPaidApi(
  { path: '/market-data', network: SOLANA_DEVNET, asset, amount, payTo, description: 'Synthetic demonstration market data' },
  httpFacilitator(facilitatorUrl),
  (_req, res) => {
    res.json({
      notice: 'SYNTHETIC DEMONSTRATION DATA. Not market information.',
      requestId: randomUUID(),
      generatedAt: new Date().toISOString(),
      series: [{ symbol: 'DEMO/USD', price: '100.00' }, { symbol: 'TEST/USD', price: '2.50' }],
    });
  },
);
app.listen(port, '127.0.0.1', () => {
  console.log(`Paid API on http://localhost:${port}/market-data`);
  console.log(`Price ${amount} base units of ${asset} on ${SOLANA_DEVNET}, paid to ${payTo}; facilitator ${facilitatorUrl}`);
});
