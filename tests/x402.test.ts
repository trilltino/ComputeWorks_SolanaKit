// Offline: the x402 client against the real Express middleware on localhost, with a
// fake facilitator and a fake payment signer. No payment is made and nothing leaves
// the machine. Live devnet settlement is a separate, manual check (see README).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse, VerifyResponse } from '@x402/core/types';
import { address, generateKeyPairSigner } from '@solana/kit';
import {
  checkPaymentOnChain, checkResourceUrl, checkTerms, purchase, selectPaymentOption, svmPaymentCreator,
  DEVNET_USDC, SOLANA_DEVNET, SOLANA_MAINNET, type CreatePayment, type PaymentTerms,
} from '../src/x402/client.ts';
import { createPaidApi } from '../src/x402/server.ts';
import { fakeRpc } from './helpers.ts';

const PAYER = address('CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5');
const PAY_TO = '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE';
const FEE_PAYER = 'HGvUCzhy8UG9vhvxbCVkRLvQzK7ep4knAEmhdUh9HKGK';
const SIG = '5xK9mF3jQWXbT8h2Ndi4LVfVYzc3eeK6dNJj4tKD5vhqRq5aG3JYtJUTBrGxXjmVprJ8x2WgvNHKf9m6cLZmYQe1';
const TERMS: PaymentTerms = { network: SOLANA_DEVNET, asset: DEVNET_USDC, payTo: PAY_TO, maxAmount: '1000' };

function facilitator(o: { verify?: VerifyResponse; settle?: SettleResponse } = {}) {
  const calls = { verify: 0, settle: 0 };
  const client: FacilitatorClient = {
    async getSupported() {
      return { kinds: [{ x402Version: 2, scheme: 'exact', network: SOLANA_DEVNET, extra: { feePayer: FEE_PAYER } }], extensions: [], signers: {} };
    },
    async verify() { calls.verify++; return o.verify ?? { isValid: true, payer: PAYER }; },
    async settle() { calls.settle++; return o.settle ?? { success: true, transaction: SIG, network: SOLANA_DEVNET, payer: PAYER }; },
  };
  return { client, calls };
}

async function withServer(f: FacilitatorClient, run: (url: string) => Promise<void>) {
  const app = createPaidApi({ path: '/market-data', network: SOLANA_DEVNET, asset: DEVNET_USDC, amount: '1000', payTo: PAY_TO, description: 'test' },
    f, (_req, res) => { res.json({ data: 'paid resource' }); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/market-data`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Stands in for the SVM signer: returns a payload for whatever single option it is given. */
function signer(tamper?: (accepted: PaymentRequirements) => PaymentRequirements) {
  const seen: PaymentRequired[] = [];
  const create: CreatePayment = async (required) => {
    seen.push(required);
    const accepted = required.accepts[0] as PaymentRequirements;
    return { x402Version: 2, resource: required.resource, accepted: tamper ? tamper(structuredClone(accepted)) : accepted, payload: { transaction: 'dGVzdA==' } } satisfies PaymentPayload;
  };
  return { create, seen };
}

test('server answers 402 with x402 v2 terms built from its configuration', async () => {
  await withServer(facilitator().client, async (url) => {
    const res = await fetch(url);
    assert.equal(res.status, 402);
    const required = JSON.parse(Buffer.from(res.headers.get('PAYMENT-REQUIRED') ?? '', 'base64').toString('utf8'));
    assert.equal(required.x402Version, 2);
    assert.deepEqual([required.accepts[0].scheme, required.accepts[0].network, required.accepts[0].asset, required.accepts[0].amount, required.accepts[0].payTo, required.accepts[0].extra.feePayer],
      ['exact', SOLANA_DEVNET, DEVNET_USDC, '1000', PAY_TO, FEE_PAYER]);
  });
});

test('paid request: one validated option is signed and the resource is returned after settlement', async () => {
  const f = facilitator();
  const s = signer();
  await withServer(f.client, async (url) => {
    const r = await purchase(url, TERMS, PAYER, s.create);
    assert.equal(r.status, 'settled');
    assert.equal(r.paymentSubmitted, true);
    assert.equal(r.settlement?.transaction, SIG);
    assert.match(r.body ?? '', /paid resource/);
    assert.equal(s.seen.length, 1);
    assert.equal(s.seen[0]?.accepts.length, 1);
    assert.ok(Object.isFrozen(r.terms));
    assert.deepEqual([f.calls.verify, f.calls.settle], [1, 1]);
  });
});

test('terms outside what the buyer configured are never signed or sent', async () => {
  for (const terms of [
    { ...TERMS, maxAmount: '999' },
    { ...TERMS, payTo: FEE_PAYER },
    { ...TERMS, asset: 'So11111111111111111111111111111111111111112' },
  ]) {
    const f = facilitator();
    const s = signer();
    await withServer(f.client, async (url) => {
      const r = await purchase(url, terms, PAYER, s.create);
      assert.equal(r.status, 'not-attempted');
      assert.equal(r.paymentSubmitted, false);
      assert.equal(s.seen.length, 0);
      assert.equal(f.calls.verify, 0);
    });
  }
});

test('a signed payload that differs from the validated terms is not sent', async () => {
  const f = facilitator();
  await withServer(f.client, async (url) => {
    const r = await purchase(url, TERMS, PAYER, signer((a) => ({ ...a, amount: '1001' })).create);
    assert.equal(r.status, 'not-attempted');
    assert.match(r.reason ?? '', /validated terms/);
    assert.equal(f.calls.verify, 0);
  });
});

test('refused payments and failed settlements are distinguished from unknown outcomes', async () => {
  const cases: [string, ReturnType<typeof facilitator>, string][] = [
    ['verify fails', facilitator({ verify: { isValid: false, invalidReason: 'insufficient_funds' } }), 'rejected'],
    ['settle fails, no transaction', facilitator({ settle: { success: false, errorReason: 'transaction_failed', transaction: '', network: SOLANA_DEVNET } }), 'rejected'],
    ['settle fails after producing a transaction', facilitator({ settle: { success: false, errorReason: 'confirmation_timeout', transaction: SIG, network: SOLANA_DEVNET } }), 'unknown'],
  ];
  for (const [name, f, status] of cases) {
    await withServer(f.client, async (url) => {
      const r = await purchase(url, TERMS, PAYER, signer().create);
      assert.equal(r.status, status, name);
      assert.equal(r.paymentSubmitted, true, name);
      assert.equal(r.body, undefined, `${name}: the resource must not be released`);
    });
  }
});

// Crafted responses for outcomes the reference middleware does not produce.
const REQUIREMENT: PaymentRequirements = { scheme: 'exact', network: SOLANA_DEVNET, asset: DEVNET_USDC, amount: '1000', payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { feePayer: FEE_PAYER } };
const challenge = (accepts: PaymentRequirements[] = [REQUIREMENT]) => new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader({ x402Version: 2, resource: { url: 'https://api.test/r' }, accepts }) } });
const settledHeader = { 'PAYMENT-RESPONSE': encodePaymentResponseHeader({ success: true, transaction: SIG, network: SOLANA_DEVNET, payer: PAYER }) };

function scripted(...responses: (Response | Error)[]) {
  let calls = 0;
  const f: typeof fetch = async () => {
    const next = responses[calls++];
    if (!next) throw new Error('unexpected extra request');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch: f, count: () => calls };
}

test('ambiguous outcomes are reported as unknown and never retried', async () => {
  const lost = scripted(challenge(), new Error('socket hang up'));
  const r1 = await purchase('https://api.test/r', TERMS, PAYER, signer().create, { fetch: lost.fetch });
  assert.deepEqual([r1.status, r1.paymentSubmitted, lost.count()], ['unknown', true, 2]);

  const noReceipt = scripted(challenge(), new Response('data', { status: 200 }));
  const r2 = await purchase('https://api.test/r', TERMS, PAYER, signer().create, { fetch: noReceipt.fetch });
  assert.deepEqual([r2.status, r2.body], ['unknown', 'data']);

  const failedAfterPay = scripted(challenge(), new Response('boom', { status: 500, headers: settledHeader }));
  const r3 = await purchase('https://api.test/r', TERMS, PAYER, signer().create, { fetch: failedAfterPay.fetch });
  assert.equal(r3.status, 'settled-resource-failed');
});

test('free, redirected and malformed responses never lead to payment', async () => {
  const s = signer();
  assert.equal((await purchase('https://api.test/r', TERMS, PAYER, s.create, { fetch: scripted(new Response('free')).fetch })).status, 'no-payment-required');
  assert.equal((await purchase('https://api.test/r', TERMS, PAYER, s.create, { fetch: scripted(new Response(null, { status: 302, headers: { location: 'https://evil.test' } })).fetch })).status, 'not-attempted');
  assert.equal((await purchase('https://api.test/r', TERMS, PAYER, s.create, { fetch: scripted(new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': 'not base64 json' } })).fetch })).status, 'not-attempted');
  assert.equal((await purchase('https://api.test/r', TERMS, PAYER, s.create, { fetch: scripted(new Response('{}', { status: 402 })).fetch })).status, 'not-attempted');
  assert.equal(s.seen.length, 0);
});

test('option selection validates every field and picks one option', () => {
  const terms = checkTerms(TERMS);
  const required = (accepts: unknown[]): PaymentRequired => ({ x402Version: 2, resource: { url: 'https://api.test/r' }, accepts: accepts as PaymentRequirements[] });
  const bad: [Partial<PaymentRequirements>, RegExp][] = [
    [{ network: 'eip155:84532' }, /network/],
    [{ network: SOLANA_MAINNET }, /network/],
    [{ scheme: 'upto' }, /scheme/],
    [{ amount: '1.5' }, /integer/],
    [{ amount: '1001' }, /outside/],
    [{ amount: '0' }, /outside/],
    [{ payTo: '1'.repeat(31) }, /payTo/],
    [{ extra: {} }, /feePayer/],
    [{ extra: { feePayer: PAYER } }, /fee payer is the buyer/],
    [{ maxTimeoutSeconds: 0 }, /maxTimeoutSeconds/],
  ];
  for (const [change, reason] of bad) {
    const r = selectPaymentOption(required([{ ...REQUIREMENT, ...change }]), terms, PAYER);
    assert.ok('reasons' in r && reason.test(r.reasons.join()), String(reason));
  }
  const r = selectPaymentOption(required([{ ...REQUIREMENT, amount: '900' }, { ...REQUIREMENT, amount: '500' }, { ...REQUIREMENT, amount: '2000' }]), terms, PAYER);
  assert.ok('selected' in r && r.selected.amount === '500');
});

test('terms and resource URLs are checked before any request', async () => {
  assert.throws(() => checkTerms({ ...TERMS, network: SOLANA_MAINNET }), /allowMainnet/);
  assert.throws(() => checkTerms({ ...TERMS, network: 'eip155:8453' }), /CAIP-2/);
  for (const maxAmount of ['0', '1.5', '1e3', '-1']) assert.throws(() => checkTerms({ ...TERMS, maxAmount }));
  assert.doesNotThrow(() => checkResourceUrl('https://api.test/r'));
  assert.doesNotThrow(() => checkResourceUrl('http://localhost:4021/market-data'));
  for (const url of ['http://api.test/r', 'https://user:pw@api.test/r', 'ftp://api.test/r', 'file:///etc/passwd']) assert.throws(() => checkResourceUrl(url));
  const s = signer();
  await assert.rejects(purchase('http://api.test/r', TERMS, PAYER, s.create, { fetch: scripted().fetch }));
});

test("the SDK's own spend controls are aligned to the buyer's cap", async () => {
  // The SDK filters the over-cap option before building a transaction, so no RPC call is made.
  const create = svmPaymentCreator(await generateKeyPairSigner(), checkTerms({ ...TERMS, maxAmount: '500' }));
  await assert.rejects(create({ x402Version: 2, resource: { url: 'https://api.test/r' }, accepts: [REQUIREMENT] }), /spendControls/);
});

test('on-chain payment check: success, exact amount, payer and recipient', async () => {
  const balance = (owner: string, amount: string) => ({ accountIndex: 1, mint: DEVNET_USDC, owner, programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', uiTokenAmount: { amount, decimals: 6, uiAmount: null, uiAmountString: '0' } });
  const tx = (err: unknown, received: string) => ({
    slot: 1n, blockTime: null, transaction: {}, version: 0,
    meta: { err, preTokenBalances: [balance(PAYER, '5000'), balance(PAY_TO, '0')], postTokenBalances: [balance(PAYER, '4000'), balance(PAY_TO, received)] },
  });
  const expected = { payer: PAYER, payTo: PAY_TO, asset: DEVNET_USDC, amount: '1000' };
  assert.equal((await checkPaymentOnChain(fakeRpc({ getTransaction: () => tx(null, '1000') }), SIG, expected)).ok, true);
  assert.equal((await checkPaymentOnChain(fakeRpc({ getTransaction: () => tx({ InstructionError: [0, 'x'] }, '1000') }), SIG, expected)).ok, false);
  assert.equal((await checkPaymentOnChain(fakeRpc({ getTransaction: () => tx(null, '999') }), SIG, expected)).ok, false);
  assert.equal((await checkPaymentOnChain(fakeRpc({ getTransaction: () => null }), SIG, expected)).ok, false);
  await assert.rejects(checkPaymentOnChain(fakeRpc({}), 'nope', expected), TypeError);
});
