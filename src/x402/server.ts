// x402 v2 seller primitive: one Express app with one payment-protected GET route,
// using the official middleware. The middleware asks the facilitator to verify the
// payment, runs the handler, then settles; if settlement fails it discards the
// handler's response and answers 402, so the resource is only released after settlement.
//
// Replaces CoralOS packages/payment-runtime/src/rails/x402-server.ts (MIT, Solana
// Foundation), which minted v1 challenges by hand and submitted transactions itself.
import express, { type Express, type RequestHandler } from 'express';
import { paymentMiddleware, x402ResourceServer } from '@x402/express';
import { HTTPFacilitatorClient, type FacilitatorClient } from '@x402/core/server';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import { checkTerms, type CheckedTerms } from './client.ts';
import { parseAddress, parseBaseUnits } from '../solana/rpc.ts';

export const X402_ORG_FACILITATOR = 'https://x402.org/facilitator';

export interface PaidRoute {
  /** Express path, e.g. "/market-data". */
  path: string;
  network: string;
  /** SPL mint the buyer pays in. */
  asset: string;
  /** Exact price in the asset's base units, as an integer string. */
  amount: string;
  payTo: string;
  description: string;
  maxTimeoutSeconds?: number;
  allowMainnet?: boolean;
}

export function createPaidApi(route: PaidRoute, facilitator: FacilitatorClient, handler: RequestHandler): Express {
  if (!/^\/[A-Za-z0-9/_-]*$/.test(route.path)) throw new Error('path must be a plain absolute path');
  const amount = parseBaseUnits(route.amount, 'amount');
  if (amount === 0n) throw new RangeError('amount must be positive');
  const terms: CheckedTerms = checkTerms({ network: route.network, asset: route.asset, maxAmount: route.amount, ...(route.allowMainnet ? { allowMainnet: true } : {}) });
  const payTo = parseAddress(route.payTo, 'payTo');

  const resourceServer = new x402ResourceServer(facilitator).register(terms.network, new ExactSvmScheme());
  const app = express();
  app.disable('x-powered-by');
  app.use(paymentMiddleware({
    [`GET ${route.path}`]: {
      accepts: {
        scheme: 'exact',
        network: terms.network,
        payTo,
        price: { asset: terms.asset, amount: amount.toString(), extra: {} },
        maxTimeoutSeconds: route.maxTimeoutSeconds ?? 60,
      },
      description: route.description,
      mimeType: 'application/json',
    },
  }, resourceServer));
  app.get(route.path, handler);
  return app;
}

export function httpFacilitator(url = X402_ORG_FACILITATOR): FacilitatorClient {
  return new HTTPFacilitatorClient({ url });
}
