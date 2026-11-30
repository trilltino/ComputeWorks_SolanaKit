// Offline: pay.sh interoperability of the x402 buyer. Challenges come from
// tests/fixtures/pay-sh-challenges.json (unpaid responses recorded from a pay.sh catalogue service
// and from pay.sh's hosted debugger); RPC answers are stubs shaped like pay.sh's hosted Surfpool
// sandbox. Nothing is signed or paid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { PAYMENT_IDENTIFIER } from '@x402/extensions/payment-identifier';
import { generateKeyPairSigner } from '@solana/kit';
import { getClusterIdentity } from '../solana/rpc.ts';
import {
  inspectPaymentChallenge,
  parsePaymentTerms,
  purchase,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type PaymentTerms,
} from '../x402/client.ts';
import { delay, fakeRpc, stubFetch, type Call } from './helpers.ts';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/pay-sh-challenges.json', import.meta.url), 'utf8'),
);
const VYBE: PaymentRequired = fixture.x402Vybe.paymentRequired;
const VYBE_URL = VYBE.resource.url;
const SOLANA_OFFER = VYBE.accepts[0] as PaymentRequired['accepts'][number];
const MAINNET_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const GENESIS = {
  mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
};

/** Terms a participant would configure for this service; the merchant's 402 never supplies them. */
const terms = (o: Partial<PaymentTerms> = {}): PaymentTerms => ({
  network: SOLANA_MAINNET,
  asset: MAINNET_USDC,
  expectedRecipient: SOLANA_OFFER.payTo,
  maxAmount: '20000',
  allowMainnet: true,
  ...o,
});
const x402 = (required: PaymentRequired = VYBE) =>
  stubFetch(
    () =>
      new Response('{}', {
        status: 402,
        headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(required) },
      }),
  );

test('a real pay.sh catalogue challenge is x402 v2; its Solana offer is evaluated against your terms', async () => {
  const unevaluated = await inspectPaymentChallenge(VYBE_URL, { fetch: x402() });
  assert.equal(unevaluated.kind, 'x402');
  if (unevaluated.kind !== 'x402') return;
  assert.deepEqual(unevaluated.extensions, ['bazaar']); // informational, with a deep schema: not a refusal
  assert.equal(unevaluated.extensionProblem, null);
  assert.deepEqual(
    unevaluated.offers.map((offer) => [offer.network, offer.verdict]),
    [
      [SOLANA_MAINNET, 'not-evaluated'],
      ['eip155:8453', 'not-evaluated'],
    ],
  );
  assert.equal(unevaluated.selectedIndex, null);

  const evaluated = await inspectPaymentChallenge(VYBE_URL, { fetch: x402(), terms: terms() });
  assert.ok(evaluated.kind === 'x402');
  assert.deepEqual(
    evaluated.offers.map((offer) => offer.verdict),
    ['acceptable', 'refused'],
  );
  assert.match(evaluated.offers[1]?.reason ?? '', /network eip155:8453/);
  assert.equal(evaluated.selectedIndex, 0);
});

test('unexpected recipients, amounts above the cap, other assets and other networks are refused', async () => {
  const cases: [Partial<PaymentTerms>, RegExp][] = [
    [
      { expectedRecipient: 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5' },
      /recipient .* is not the expected/,
    ],
    [{ maxAmount: '11999' }, /amount 12000 is above the maximum 11999/],
    [{ asset: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' }, /asset .* is not/],
    [{ network: SOLANA_DEVNET, asset: MAINNET_USDC }, /network .* is not solana:EtWTRAB/],
  ];
  for (const [override, pattern] of cases) {
    const result = await inspectPaymentChallenge(VYBE_URL, { fetch: x402(), terms: terms(override) });
    assert.ok(result.kind === 'x402');
    assert.equal(result.selectedIndex, null);
    assert.match(result.offers[0]?.reason ?? '', pattern);
  }
  // Mainnet terms need an explicit opt-in even to be evaluated.
  assert.throws(() => parsePaymentTerms(terms({ allowMainnet: false })), /allowMainnet/);
});

test("pay.sh's MPP challenge is a different protocol: refused by name, and purchase sends nothing", async () => {
  const mpp = stubFetch(
    () =>
      new Response(JSON.stringify(fixture.mppDebugger.body), {
        status: 402,
        headers: { 'WWW-Authenticate': fixture.mppDebugger.wwwAuthenticate },
      }),
  );
  const inspected = await inspectPaymentChallenge('https://debugger.pay.sh/mpp/quote/AAPL', { fetch: mpp });
  assert.deepEqual(inspected.kind === 'refused' && [inspected.httpStatus, /MPP/.test(inspected.reason)], [
    402,
    true,
  ]);

  const payer = await generateKeyPairSigner();
  let signed = false;
  const result = await purchase(
    'https://debugger.pay.sh/mpp/quote/AAPL',
    terms(),
    payer.address,
    async () => {
      signed = true;
      throw new Error('unreachable');
    },
    { fetch: mpp },
  );
  assert.deepEqual([result.status, result.paymentPayloadSent, signed], ['not-attempted', false, false]);
  assert.match('reason' in result ? result.reason : '', /MPP/);
});

test('payment-identifier is answered; unknown or malformed extensions are reported before any signing', async () => {
  const withIdentifier = {
    ...VYBE,
    extensions: { ...VYBE.extensions, [PAYMENT_IDENTIFIER]: { info: { required: false } } },
  };
  const ok = await inspectPaymentChallenge(VYBE_URL, { fetch: x402(withIdentifier), terms: terms() });
  assert.deepEqual(ok.kind === 'x402' && [ok.extensionProblem, ok.selectedIndex], [null, 0]);

  for (const [extensions, pattern] of [
    [{ 'sign-up-now': {} }, /unsupported x402 extension "sign-up-now"/],
    [{ [PAYMENT_IDENTIFIER]: { info: { required: 'yes' } } }, /payment-identifier declaration is malformed/],
  ] as const) {
    const result = await inspectPaymentChallenge(VYBE_URL, {
      fetch: x402({ ...VYBE, extensions }),
      terms: terms(),
    });
    assert.match(result.kind === 'x402' ? (result.extensionProblem ?? '') : '', pattern);
    assert.equal(result.kind === 'x402' && result.selectedIndex, null); // purchase() would sign nothing
  }
  // A processed extension still has a depth bound; informational ones are never read.
  const deep = { [PAYMENT_IDENTIFIER]: { info: { a: { b: { c: { d: { e: 1 } } } } } } };
  const refused = await inspectPaymentChallenge(VYBE_URL, { fetch: x402({ ...VYBE, extensions: deep }) });
  assert.match(refused.kind === 'refused' ? refused.reason : '', /nested too deeply/);
});

test('redirects, free resources, foreign resources, payment headers and deadlines', async () => {
  const redirect = await inspectPaymentChallenge(VYBE_URL, {
    fetch: stubFetch(
      () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/' } }),
    ),
  });
  assert.deepEqual(redirect, { kind: 'refused', httpStatus: 307, reason: 'redirects are not followed' });
  const free = await inspectPaymentChallenge(VYBE_URL, { fetch: stubFetch(() => new Response('{}')) });
  assert.deepEqual(free, { kind: 'no-payment-required', httpStatus: 200 });
  const elsewhere = await inspectPaymentChallenge('https://x402-api.vybenetwork.xyz/v4/other', {
    fetch: x402(),
  });
  assert.match(elsewhere.kind === 'refused' ? elsewhere.reason : '', /different resource/);
  await assert.rejects(
    inspectPaymentChallenge(VYBE_URL, { fetch: x402(), headers: { 'PAYMENT-SIGNATURE': 'x' } }),
    /payment headers/,
  );
  const hang = stubFetch(async (call) => {
    await delay(5_000, call.signal);
    return new Response('{}');
  });
  await assert.rejects(inspectPaymentChallenge(VYBE_URL, { fetch: hang, timeoutMs: 30 }), /abort|timeout/i);
});

test("sandbox separation: pay.sh's Surfpool sandbox reports mainnet's genesis but is identified as a simulator", async () => {
  const cluster = (genesis: string, surfnet: boolean, calls: Call[] = []) =>
    fakeRpc(
      {
        getGenesisHash: () => genesis,
        getVersion: () => ({
          'feature-set': 565236538,
          'solana-core': '4.2.2',
          ...(surfnet ? { 'surfnet-version': '1.6.0' } : {}),
        }),
      },
      calls,
    );
  // Answers recorded from https://402.surfnet.dev:8899 on 2026-11-30: mainnet genesis, surfnet-version 1.6.0.
  const sandbox = await getClusterIdentity(cluster(GENESIS.mainnet, true));
  assert.deepEqual(sandbox, { network: SOLANA_MAINNET, simulator: 'surfnet' });
  assert.deepEqual(await getClusterIdentity(cluster(GENESIS.mainnet, false)), {
    network: SOLANA_MAINNET,
    simulator: null,
  });
  assert.deepEqual(await getClusterIdentity(cluster(GENESIS.devnet, false)), {
    network: SOLANA_DEVNET,
    simulator: null,
  });

  // A sandbox offer is labelled with mainnet's network and mint, so default (devnet) terms refuse it.
  const sandboxOffer = await inspectPaymentChallenge(VYBE_URL, {
    fetch: x402(),
    terms: terms({ network: SOLANA_DEVNET }),
  });
  assert.ok(sandboxOffer.kind === 'x402' && sandboxOffer.selectedIndex === null);
});
