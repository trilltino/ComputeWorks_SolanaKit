// Payment terms shared by the x402 buyer and seller: supported networks, assets,
// amounts and recipients. No signing or HTTP code, so either side can import it alone.
import { address, type Address } from '@solana/kit';
import { parseAddress, parseAmount, SOLANA_NETWORKS } from '../solana/rpc.ts';

export const SOLANA_DEVNET = SOLANA_NETWORKS.devnet;
export const SOLANA_MAINNET = SOLANA_NETWORKS.mainnet;
export const DEVNET_USDC = address('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const MAX_TIMEOUT_SECONDS = 3600;

/** The Solana networks this kit pays on. Mainnet always needs an explicit opt-in. */
export type PaymentNetwork = typeof SOLANA_DEVNET | typeof SOLANA_MAINNET;

export function checkNetwork(network: unknown, allowMainnet = false): PaymentNetwork {
  if (network === SOLANA_DEVNET) return SOLANA_DEVNET;
  if (network === SOLANA_MAINNET) {
    if (!allowMainnet) throw new Error('Mainnet payments need allowMainnet: true');
    return SOLANA_MAINNET;
  }
  throw new TypeError(`network must be ${SOLANA_DEVNET} (devnet) or ${SOLANA_MAINNET} (mainnet)`);
}

/** What a buyer is prepared to pay, configured by the developer, never taken from a server or a model. */
export interface PaymentTerms {
  network: string;
  /** SPL mint address. */
  asset: string;
  /** The recipient you expect. Required: a merchant's 402 alone never decides who is paid. */
  payTo: string;
  /** Upper bound in the asset's base units, as an integer string. */
  maxAmount: string;
  allowMainnet?: boolean;
}

export interface CheckedTerms {
  readonly network: PaymentNetwork;
  readonly asset: Address;
  readonly payTo: Address;
  readonly maxAmount: bigint;
}

export function checkTerms(terms: PaymentTerms): CheckedTerms {
  return Object.freeze({
    network: checkNetwork(terms.network, terms.allowMainnet === true),
    asset: parseAddress(terms.asset, 'asset'),
    payTo: parseAddress(terms.payTo, 'payTo'),
    maxAmount: parseAmount(terms.maxAmount, 'maxAmount', { positive: true }),
  });
}

export function checkTimeoutSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_SECONDS) {
    throw new RangeError(`maxTimeoutSeconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`);
  }
  return value;
}
