// Payment terms shared by the x402 buyer and seller: supported networks, assets, amounts
// and recipients. No signing or HTTP code, so either side can import it alone.
// `expectedRecipient` (buyer) and `recipient` (seller) are this kit's names for the x402
// wire field `payTo`; the conversion happens where requirements are read or written.
import { address, type Address } from '@solana/kit';
import { parseAddress, parseAmount, SOLANA_NETWORKS } from '../solana/rpc.ts';

export const SOLANA_DEVNET = SOLANA_NETWORKS.devnet;
export const SOLANA_MAINNET = SOLANA_NETWORKS.mainnet;
export const DEVNET_USDC = address('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const MAX_TIMEOUT_SECONDS = 3600;

/** The Solana networks this kit pays on. Mainnet always needs an explicit opt-in. */
export type PaymentNetwork = typeof SOLANA_DEVNET | typeof SOLANA_MAINNET;

/** What a buyer is prepared to pay, configured by the developer, never taken from a server or a model. */
export interface PaymentTerms {
  network: string;
  /** SPL mint address. */
  asset: string;
  /** The `payTo` you expect. Required: a merchant's 402 alone never decides who is paid. */
  expectedRecipient: string;
  /** Upper bound in the asset's base units, as an integer string. */
  maxAmount: string;
  allowMainnet?: boolean;
}

export interface ValidatedPaymentTerms {
  readonly network: PaymentNetwork;
  readonly asset: Address;
  readonly expectedRecipient: Address;
  readonly maxAmount: bigint;
}

export function parsePaymentNetwork(network: unknown, allowMainnet = false): PaymentNetwork {
  if (network === SOLANA_DEVNET) return SOLANA_DEVNET;
  if (network === SOLANA_MAINNET) {
    if (!allowMainnet) throw new Error('Mainnet payments need allowMainnet: true');
    return SOLANA_MAINNET;
  }
  throw new TypeError(`network must be ${SOLANA_DEVNET} (devnet) or ${SOLANA_MAINNET} (mainnet)`);
}

export function parsePaymentTerms(terms: PaymentTerms): ValidatedPaymentTerms {
  return Object.freeze({
    network: parsePaymentNetwork(terms.network, terms.allowMainnet === true),
    asset: parseAddress(terms.asset, 'asset'),
    expectedRecipient: parseAddress(terms.expectedRecipient, 'expectedRecipient'),
    maxAmount: parseAmount(terms.maxAmount, 'maxAmount', { positive: true }),
  });
}

export function parseTimeoutSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_SECONDS) {
    throw new RangeError(`maxTimeoutSeconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`);
  }
  return value;
}
