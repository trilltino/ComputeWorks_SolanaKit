// x402 v2 seller primitive: an Express app with one payment-protected GET route,
// using the official middleware (@x402/express 2.32.0). For each paid request the
// middleware:
//   1. asks the facilitator to verify the payment;
//   2. runs your handler, buffering its response;
//   3. if the handler answered >= 400, cancels settlement and sends that response;
//   4. otherwise asks the facilitator to settle, and only then releases the response
//      (with a PAYMENT-RESPONSE header). If settlement fails the response is discarded
//      and the buyer gets 402.
// So the response is withheld until settlement, but the handler has already run:
// side effects inside it (writes, external calls) happen before settlement and are
// not undone. Keep handlers side-effect free, or make their effects safe to repeat.
import express, { type Express, type RequestHandler } from 'express';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient, type FacilitatorClient } from '@x402/core/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import { parseHttpUrl, parseAddress, parseAmount } from '../solana/rpc.ts';
import { parsePaymentNetwork, parseTimeoutSeconds } from './terms.ts';

export { DEVNET_USDC, SOLANA_DEVNET, SOLANA_MAINNET } from './terms.ts';
export const X402_ORG_FACILITATOR = 'https://x402.org/facilitator';

export interface PaidRoute {
  /** Express path, e.g. "/market-data". Letters, digits, "/", "_" and "-" only. */
  path: string;
  network: string;
  /** SPL mint the buyer pays in. */
  asset: string;
  /** Exact price in the asset's base units, as an integer string. */
  amount: string;
  /** Receives the payment (the x402 `payTo`). Needs an associated token account for `asset`. */
  recipient: string;
  description: string;
  /** Default 60. */
  maxTimeoutSeconds?: number;
  allowMainnet?: boolean;
}

export function createPaidApi(
  route: PaidRoute,
  facilitator: FacilitatorClient,
  handler: RequestHandler,
): Express {
  if (
    typeof route.path !== 'string' ||
    !/^\/[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/.test(route.path) ||
    route.path.length > 200
  ) {
    throw new TypeError('path must be a plain absolute path such as /market-data');
  }
  const network = parsePaymentNetwork(route.network, route.allowMainnet === true);
  const asset = parseAddress(route.asset, 'asset');
  const recipient = parseAddress(route.recipient, 'recipient');
  const amount = parseAmount(route.amount, 'amount', { positive: true });
  const maxTimeoutSeconds = parseTimeoutSeconds(route.maxTimeoutSeconds ?? 60);
  if (typeof route.description !== 'string' || !route.description.trim() || route.description.length > 500) {
    throw new TypeError('description must be 1 to 500 characters');
  }

  const resourceServer = new x402ResourceServer(facilitator).register(network, new ExactSvmScheme());
  const app = express();
  app.disable('x-powered-by');
  app.use(
    paymentMiddleware(
      {
        [`GET ${route.path}`]: {
          accepts: {
            scheme: 'exact',
            network,
            payTo: recipient,
            price: { asset, amount: amount.toString(), extra: {} },
            maxTimeoutSeconds,
          },
          description: route.description,
          mimeType: 'application/json',
        },
      },
      resourceServer,
    ),
  );
  app.get(route.path, handler);
  return app;
}

/** HTTP facilitator client. https only (or http on localhost). */
export function httpFacilitator(url: string = X402_ORG_FACILITATOR): FacilitatorClient {
  parseHttpUrl(url, 'Facilitator URL');
  return new HTTPFacilitatorClient({ url });
}
