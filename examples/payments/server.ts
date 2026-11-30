// npm run example:payment-server
// A loopback-only paid API. GET /market-data costs X402_PRICE base units of devnet
// USDC. The response is synthetic and the handler has no side effects.
import { randomUUID } from 'node:crypto';
import { safeErrorMessage } from '../../solana/index.ts';
import {
  createPaidApi,
  httpFacilitator,
  DEVNET_USDC,
  SOLANA_DEVNET,
  X402_ORG_FACILITATOR,
} from '../../x402/server.ts';

function start() {
  const recipient = process.env.X402_PAY_TO;
  if (!recipient) {
    throw new Error('Set X402_PAY_TO to the devnet address that receives payments');
  }
  const port = Number(process.env.X402_PORT || 4021);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('X402_PORT must be an integer from 1 to 65535');
  }
  const facilitatorUrl = process.env.X402_FACILITATOR_URL || X402_ORG_FACILITATOR;
  const asset = process.env.X402_ASSET || DEVNET_USDC;
  const amount = process.env.X402_PRICE || '1000';
  const app = createPaidApi(
    {
      path: '/market-data',
      network: SOLANA_DEVNET,
      asset,
      amount,
      recipient,
      description: 'Synthetic demonstration market data',
    },
    httpFacilitator(facilitatorUrl),
    (_request, response) => {
      response.json({
        notice: 'SYNTHETIC DEMONSTRATION DATA. Not market information.',
        requestId: randomUUID(),
        generatedAt: new Date().toISOString(),
        series: [
          { symbol: 'DEMO/USD', price: '100.00' },
          { symbol: 'TEST/USD', price: '2.50' },
        ],
      });
    },
  );

  const server = app.listen(port, '127.0.0.1', (error?: Error) => {
    if (error) {
      console.error('Payment server failed to start:', safeErrorMessage(error));
      process.exitCode = 1;
      return;
    }
    console.log(`Paid API on http://localhost:${port}/market-data`);
    console.log(`Price ${amount} base units of ${asset} on ${SOLANA_DEVNET}, paid to ${recipient}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => server.close());
  }
}

try {
  start();
} catch (error) {
  console.error('Payment server failed:', safeErrorMessage(error));
  process.exitCode = 1;
}
