// Mainnet market prices from Jupiter Price API V3. Adapted from the author's CoralOS
// solana-agent-tools prices (MIT). Jupiter prices tokens from recent swaps; it gives
// no publish time or confidence, and its price is a JSON float: display it, never
// settle with it. Keyless requests are rate-limited (0.5 per second at the time of
// writing); pass an API key for more.
import { deadlineSignal, isRecord, parseAddress, type CallOptions } from './rpc.ts';

export const JUPITER_PRICE_URL = 'https://api.jup.ag/price/v3';
const MAX_JUPITER_RESPONSE_BYTES = 65_536;

export interface TokenPrice {
  source: 'jupiter-price-api-v3';
  market: 'solana-mainnet';
  mint: string;
  quoteCurrency: 'USD';
  /** Jupiter's JSON number. Not for settlement arithmetic. */
  usdPrice: number;
  /** Jupiter's `blockId`, the mainnet slot the price was computed at, when given. */
  priceSlot: string | null;
  /** Jupiter reports neither. Its `createdAt` is the token's creation date, not a price time. */
  publishTime: null;
  confidence: null;
}

export interface JupiterOptions extends CallOptions {
  apiKey?: string;
  fetch?: typeof fetch;
}

/** USD price of one mainnet mint. Throws if Jupiter omits it (Jupiter drops tokens it cannot price reliably). */
export async function getTokenPrice(mintInput: unknown, options: JupiterOptions = {}): Promise<TokenPrice> {
  const mint = parseAddress(mintInput, 'mint');
  const url = new URL(JUPITER_PRICE_URL);
  url.searchParams.set('ids', mint);
  const response = await (options.fetch ?? fetch)(url, {
    headers: options.apiKey
      ? { 'x-api-key': options.apiKey, accept: 'application/json' }
      : { accept: 'application/json' },
    redirect: 'error',
    signal: deadlineSignal(options),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Jupiter price API returned HTTP ${response.status}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(await readLimitedText(response, MAX_JUPITER_RESPONSE_BYTES));
  } catch (error) {
    throw new Error(
      `Jupiter price response is unreadable: ${error instanceof Error ? error.message : 'invalid'}`,
    );
  }
  if (!isRecord(body)) throw new Error('Jupiter price response is not an object');
  const item = Object.hasOwn(body, mint) ? body[mint] : undefined;
  if (item === undefined) throw new Error(`Jupiter returned no price for ${mint}`);
  if (
    !isRecord(item) ||
    typeof item.usdPrice !== 'number' ||
    !Number.isFinite(item.usdPrice) ||
    item.usdPrice <= 0
  ) {
    throw new Error(`Jupiter price for ${mint} is malformed`);
  }
  const block = item.blockId;
  if (
    block !== undefined &&
    block !== null &&
    !(typeof block === 'number' && Number.isSafeInteger(block) && block >= 0)
  ) {
    throw new Error(`Jupiter blockId for ${mint} is malformed`);
  }
  return {
    source: 'jupiter-price-api-v3',
    market: 'solana-mainnet',
    mint,
    quoteCurrency: 'USD',
    usdPrice: item.usdPrice,
    priceSlot: typeof block === 'number' ? String(block) : null,
    publishTime: null,
    confidence: null,
  };
}

/** Read at most `limit` bytes of a response body, cancelling the stream if it is larger. */
async function readLimitedText(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > limit) {
    await response.body?.cancel();
    throw new Error(`response is larger than ${limit} bytes`);
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`response is larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}
