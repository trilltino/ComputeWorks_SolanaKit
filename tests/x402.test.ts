// Offline: the x402 buyer against the real Express middleware on localhost, with a
// fake facilitator. The happy path signs with the real @x402/svm ExactSvmScheme against
// a local JSON-RPC stub. No payment is made and nothing leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type { PaymentRequired, PaymentRequirements, SettleResponse, VerifyResponse } from '@x402/core/types';
import {
  declarePaymentIdentifierExtension,
  extractPaymentIdentifier,
  PAYMENT_IDENTIFIER,
} from '@x402/extensions/payment-identifier';
import { AccountRole, generateKeyPairSigner, type Address } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  parsePaymentTerms,
  purchase,
  selectPaymentOption,
  createSvmPaymentSigner,
  verifySettlement,
  DEVNET_USDC,
  SOLANA_DEVNET,
  SOLANA_MAINNET,
  type PaymentSigner,
  type PaymentTerms,
  type PurchaseResult,
  type SettlementExpectation,
} from '../x402/client.ts';
import { createPaidApi, httpFacilitator } from '../x402/server.ts';
import { TOKEN_PROGRAMS } from '../solana/balances.ts';
import { decodeWireTransaction } from '../solana/message.ts';
import { decodeBase64, U64_MAX } from '../solana/rpc.ts';
import { b64, BLOCKHASH, fakeRpc, mintBytes, paymentTx, rpcServer } from './helpers.ts';

const BUYER = await generateKeyPairSigner();
const FEE_PAYER = await generateKeyPairSigner();
const PAY_TO = (await generateKeyPairSigner()).address;
const OTHER = (await generateKeyPairSigner()).address;
const SIG = '5xK9mF3jQWXbT8h2Ndi4LVfVYzc3eeK6dNJj4tKD5vhqRq5aG3JYtJUTBrGxXjmVprJ8x2WgvNHKf9m6cLZmYQe1';
const TERMS: PaymentTerms = {
  network: SOLANA_DEVNET,
  asset: DEVNET_USDC,
  expectedRecipient: PAY_TO,
  maxAmount: '1000',
};

function facilitator(
  o: { verify?: VerifyResponse; settle?: SettleResponse; transactionVersions?: number[] } = {},
) {
  const calls = { verify: 0, settle: 0 };
  // x402.org advertises transactionVersions [0, 1]; without it the SDK builds v0.
  const extra = {
    feePayer: FEE_PAYER.address,
    ...(o.transactionVersions ? { transactionVersions: o.transactionVersions } : {}),
  };
  const client: FacilitatorClient = {
    async getSupported() {
      return {
        kinds: [{ x402Version: 2, scheme: 'exact', network: SOLANA_DEVNET, extra }],
        extensions: [],
        signers: {},
      };
    },
    async verify() {
      calls.verify++;
      return o.verify ?? { isValid: true, payer: BUYER.address };
    },
    async settle() {
      calls.settle++;
      return o.settle ?? { success: true, transaction: SIG, network: SOLANA_DEVNET, payer: BUYER.address };
    },
  };
  return { client, calls };
}

const paidResource: RequestHandler = (_req, res) => {
  res.json({ data: 'paid resource' });
};

async function withServer(
  f: FacilitatorClient,
  run: (url: string) => Promise<void>,
  handler: RequestHandler = paidResource,
) {
  const app = createPaidApi(
    {
      path: '/market-data',
      network: SOLANA_DEVNET,
      asset: DEVNET_USDC,
      amount: '1000',
      recipient: PAY_TO,
      description: 'test',
    },
    f,
    handler,
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/market-data`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** The real SDK signer, with mint and blockhash served by a local RPC stub. */
async function withSdkSigner(run: (create: PaymentSigner) => Promise<void>, maxAmount = '1000') {
  const rpc = await rpcServer({
    getAccountInfo: () => ({
      context: { slot: 1 },
      value: {
        data: [Buffer.from(mintBytes(6)).toString('base64'), 'base64'],
        executable: false,
        lamports: 1,
        owner: TOKEN_PROGRAMS['spl-token'],
        rentEpoch: 0,
        space: 82,
      },
    }),
    getLatestBlockhash: () => ({
      context: { slot: 1 },
      value: { blockhash: BLOCKHASH, lastValidBlockHeight: 100 },
    }),
  });
  try {
    await run(createSvmPaymentSigner(BUYER, parsePaymentTerms({ ...TERMS, maxAmount }), rpc.url));
  } finally {
    await rpc.close();
  }
}

/** A creator returning a hand-built transaction (optionally deviating from the terms) with honest metadata. */
function craftedCreator(deviation: Partial<Parameters<typeof paymentTx>[0]> = {}) {
  const seen: PaymentRequired[] = [];
  const create: PaymentSigner = async (required) => {
    seen.push(required);
    const accepted = required.accepts[0] as PaymentRequirements;
    const tx = await paymentTx({
      payer: BUYER,
      feePayer: FEE_PAYER,
      payTo: accepted.payTo as Address,
      mint: accepted.asset as Address,
      amount: BigInt(accepted.amount),
      ...deviation,
    });
    return {
      x402Version: 2,
      resource: required.resource,
      accepted,
      payload: { transaction: tx.buyerSigned },
    };
  };
  return { create, seen };
}

test('server answers 402 with x402 v2 terms built from its configuration', async () => {
  await withServer(facilitator().client, async (url) => {
    const res = await fetch(url);
    assert.equal(res.status, 402);
    const required = JSON.parse(
      Buffer.from(res.headers.get('PAYMENT-REQUIRED') ?? '', 'base64').toString('utf8'),
    );
    const option = required.accepts[0];
    assert.equal(required.x402Version, 2);
    assert.deepEqual(
      [option.scheme, option.network, option.asset, option.amount, option.payTo, option.extra.feePayer],
      ['exact', SOLANA_DEVNET, DEVNET_USDC, '1000', PAY_TO, FEE_PAYER.address],
    );
  });
});

test('paid request with the real SDK signer (v0 and v1): one validated option, checked transaction, resource after settlement', async () => {
  for (const [transactionVersions, expectedVersion] of [
    [undefined, 0],
    [[0, 1], 1],
  ] as const) {
    const f = facilitator(transactionVersions ? { transactionVersions: [...transactionVersions] } : {});
    await withSdkSigner(async (sdk) => {
      const seen: PaymentRequired[] = [];
      const create: PaymentSigner = (r) => {
        seen.push(r);
        return sdk(r);
      };
      await withServer(f.client, async (url) => {
        const r = await purchase(url, TERMS, BUYER.address, create);
        assert.equal(r.status, 'settlement-reported', 'reason' in r ? r.reason : '');
        assert.ok(r.status === 'settlement-reported');
        assert.equal(r.paymentPayloadSent, true);
        assert.equal(r.settlement.transaction, SIG);
        assert.match('body' in r ? r.body : '', /paid resource/);
        assert.equal(
          decodeWireTransaction(decodeBase64(r.signedTransaction)).message.version,
          expectedVersion,
        );
        assert.ok(Object.isFrozen(r.terms));
        assert.deepEqual(
          [seen.length, seen[0]?.accepts.length, f.calls.verify, f.calls.settle],
          [1, 1, 1, 1],
        );
      });
    });
  }
});

test("the SDK's own spend controls are aligned to the buyer's cap", async () => {
  // The SDK filters the over-cap option before building a transaction, so no RPC call is made.
  const create = createSvmPaymentSigner(
    await generateKeyPairSigner(),
    parsePaymentTerms({ ...TERMS, maxAmount: '500' }),
  );
  const option: PaymentRequirements = {
    scheme: 'exact',
    network: SOLANA_DEVNET,
    asset: DEVNET_USDC,
    amount: '1000',
    payTo: PAY_TO,
    maxTimeoutSeconds: 60,
    extra: { feePayer: FEE_PAYER.address },
  };
  await assert.rejects(
    create({ x402Version: 2, resource: { url: 'https://api.test/r' }, accepts: [option] }),
    /spendControls/,
  );
});

test('terms: a trusted recipient is required; only supported networks; mainnet needs opt-in; u64 caps', () => {
  // A JavaScript caller can omit the recipient; the runtime check must refuse it.
  const withoutRecipient = { network: TERMS.network, asset: TERMS.asset, maxAmount: TERMS.maxAmount };
  assert.throws(() => parsePaymentTerms(withoutRecipient as PaymentTerms), /expectedRecipient/);
  assert.throws(() => parsePaymentTerms({ ...TERMS, network: SOLANA_MAINNET }), /allowMainnet/);
  assert.equal(
    parsePaymentTerms({ ...TERMS, network: SOLANA_MAINNET, allowMainnet: true }).network,
    SOLANA_MAINNET,
  );
  for (const network of [
    'eip155:8453',
    'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z',
    'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa',
  ])
    assert.throws(() => parsePaymentTerms({ ...TERMS, network }), TypeError);
  for (const maxAmount of ['0', '1.5', '1e3', '-1', (U64_MAX + 1n).toString()]) {
    assert.throws(() => parsePaymentTerms({ ...TERMS, maxAmount }), Error, maxAmount);
  }
  assert.ok(Object.isFrozen(parsePaymentTerms(TERMS)));
});

test('terms outside what the buyer configured are never signed or sent', async () => {
  for (const terms of [
    { ...TERMS, maxAmount: '999' },
    { ...TERMS, expectedRecipient: OTHER },
    { ...TERMS, asset: 'So11111111111111111111111111111111111111112' },
  ]) {
    const f = facilitator();
    const s = craftedCreator();
    await withServer(f.client, async (url) => {
      const r = await purchase(url, terms, BUYER.address, s.create);
      assert.deepEqual(
        [r.status, r.paymentPayloadSent, s.seen.length, f.calls.verify],
        ['not-attempted', false, 0, 0],
      );
    });
  }
});

const REQUIREMENT: PaymentRequirements = {
  scheme: 'exact',
  network: SOLANA_DEVNET,
  asset: DEVNET_USDC,
  amount: '1000',
  payTo: PAY_TO,
  maxTimeoutSeconds: 60,
  extra: { feePayer: FEE_PAYER.address },
};
const challengeHeader = (o: Partial<PaymentRequired> = {}) =>
  encodePaymentRequiredHeader({
    x402Version: 2,
    resource: { url: 'https://api.test/r' },
    accepts: [REQUIREMENT],
    ...o,
  });
const challenge = (o: Partial<PaymentRequired> = {}) =>
  new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': challengeHeader(o) } });
const settledHeader = {
  'PAYMENT-RESPONSE': encodePaymentResponseHeader({
    success: true,
    transaction: SIG,
    network: SOLANA_DEVNET,
    payer: BUYER.address,
  }),
};

function scripted(...responses: (Response | Error)[]) {
  const requests: RequestInit[] = [];
  const f: typeof fetch = async (_input, init) => {
    requests.push(init ?? {});
    const next = responses[requests.length - 1];
    if (!next) throw new Error('unexpected extra request');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch: f, requests };
}
const buy = (
  s: ReturnType<typeof scripted>,
  create: PaymentSigner = craftedCreator().create,
  terms = TERMS,
) => purchase('https://api.test/r', terms, BUYER.address, create, { fetch: s.fetch });

test('official payment identifiers are answered; unsafe extension terms fail before signing', async () => {
  const declaration = declarePaymentIdentifierExtension(true);
  const paid = scripted(
    challenge({ extensions: { [PAYMENT_IDENTIFIER]: declaration } }),
    new Response('ok', { status: 200, headers: settledHeader }),
  );
  const result = await buy(paid);
  assert.equal(result.status, 'settlement-reported');
  assert.ok('paymentId' in result && result.paymentId);
  const paymentHeader = new Headers(paid.requests[1]?.headers).get('PAYMENT-SIGNATURE');
  assert.ok(paymentHeader);
  const payload = decodePaymentSignatureHeader(paymentHeader);
  assert.equal(extractPaymentIdentifier(payload), result.paymentId);
  assert.deepEqual(declaration.info, { required: true }); // the server's object was not mutated

  for (const [name, extensions, pattern] of [
    ['unknown', { experimental: { info: {} } }, /unsupported x402 extension/],
    ['malformed identifier', { [PAYMENT_IDENTIFIER]: { info: { required: 'yes' } } }, /malformed/],
  ] as const) {
    const call = scripted(challenge({ extensions }));
    const refusal = await buy(call);
    assert.equal(refusal.status, 'not-attempted', name);
    assert.match('reason' in refusal ? refusal.reason : '', pattern, name);
    assert.equal(call.requests.length, 1, `${name}: no payment was sent`);
  }

  for (const [name, extra, pattern] of [
    ['multi-payee split', { ...REQUIREMENT.extra, splits: [{ recipient: OTHER, amount: '1' }] }, /splits/],
    ['ATA creation', { ...REQUIREMENT.extra, ataCreationRequired: true }, /token account creation/],
  ] as const) {
    const call = scripted(challenge({ accepts: [{ ...REQUIREMENT, extra }] }));
    const refusal = await buy(call);
    assert.equal(refusal.status, 'not-attempted', name);
    assert.match('reason' in refusal ? refusal.reason : '', pattern, name);
    assert.equal(call.requests.length, 1, `${name}: no payment was sent`);
  }
});

test('the signed transaction itself must be the validated payment', async () => {
  const cases: [string, Parameters<typeof craftedCreator>[0], RegExp][] = [
    ['different recipient', { destinationOwner: OTHER }, /destination/],
    ['different amount', { amount: 1001n }, /amount 1001/],
    ['different mint', { mint: 'So11111111111111111111111111111111111111112' as Address }, /mint/],
    [
      'extra instruction',
      { extra: [getTransferSolInstruction({ source: BUYER, destination: OTHER, amount: 1n })] },
      /unexpected program/,
    ],
    ['not signed by the buyer', { omitPayerSignature: true }, /not validly signed|does not sign/],
    ['buyer pays the fee', { feePayer: BUYER }, /fee payer/],
  ];
  for (const [name, deviation, pattern] of cases) {
    const s = scripted(challenge());
    const r = await buy(s, craftedCreator(deviation).create);
    assert.equal(r.status, 'not-attempted', name);
    assert.match('reason' in r ? r.reason : '', pattern, name);
    assert.equal(s.requests.length, 1, `${name}: nothing sent`);
  }
  const relabelled: PaymentSigner = async (required) => ({
    ...(await craftedCreator().create(required)),
    accepted: { ...REQUIREMENT, amount: '999' },
  });
  const r = await buy(scripted(challenge()), relabelled);
  assert.match('reason' in r ? r.reason : '', /selected option/);
});

test('callers cannot inject payment headers; only GET without redirects', async () => {
  for (const name of ['PAYMENT-SIGNATURE', 'payment-signature', 'X-PAYMENT', 'Payment-Required']) {
    const s = scripted(new Response('free'));
    await assert.rejects(
      purchase('https://api.test/r', TERMS, BUYER.address, craftedCreator().create, {
        fetch: s.fetch,
        headers: { [name]: 'forged' },
      }),
      TypeError,
    );
    assert.equal(s.requests.length, 0);
  }
  const s = scripted(new Response('free'));
  await purchase('https://api.test/r', TERMS, BUYER.address, craftedCreator().create, {
    fetch: s.fetch,
    headers: { accept: 'application/json' },
  });
  assert.deepEqual(
    [s.requests[0]?.method, s.requests[0]?.redirect, new Headers(s.requests[0]?.headers).get('accept')],
    ['GET', 'manual', 'application/json'],
  );
  for (const url of [
    'http://api.test/r',
    'https://user:pw@api.test/r',
    'ftp://api.test/r',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(
      purchase(url, TERMS, BUYER.address, craftedCreator().create, { fetch: scripted().fetch }),
      TypeError,
    );
  }
});

test('free, redirected, unreachable and malformed challenges never lead to payment', async () => {
  const s = craftedCreator();
  const expect = async (status: string, pattern: RegExp, ...responses: (Response | Error)[]) => {
    const r = await buy(scripted(...responses), s.create);
    assert.equal(r.status, status, String(pattern));
    if ('reason' in r) assert.match(r.reason, pattern);
  };
  await expect('no-payment-required', /./, new Response('free'));
  await expect(
    'not-attempted',
    /redirects/,
    new Response(null, { status: 302, headers: { location: 'https://evil.test' } }),
  );
  await expect('not-attempted', /request failed/, new Error('ECONNREFUSED'));
  await expect(
    'not-attempted',
    /not decodable/,
    new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': 'not base64 json' } }),
  );
  await expect('not-attempted', /without a PAYMENT-REQUIRED/, new Response('{}', { status: 402 }));
  await expect(
    'not-attempted',
    /too large/,
    new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': 'A'.repeat(20_000) } }),
  );
  await expect(
    'not-attempted',
    /v2/,
    new Response('{}', { status: 402, headers: { 'PAYMENT-REQUIRED': challengeHeader({ x402Version: 1 }) } }),
  );
  await expect(
    'not-attempted',
    /different resource/,
    challenge({ resource: { url: 'https://api.test/other' } }),
  );
  await expect('not-attempted', /no payment options|not a valid/, challenge({ accepts: [] }));
  await expect(
    'not-attempted',
    /nested too deeply/,
    challenge({
      accepts: [{ ...REQUIREMENT, extra: { feePayer: FEE_PAYER.address, a: { b: { c: { d: 1 } } } } }],
    }),
  );
  assert.equal(s.seen.length, 0);
});

test('after the payment is sent, every outcome keeps that fact and any settlement it saw', async () => {
  const sent = (r: PurchaseResult) => {
    assert.equal(r.paymentPayloadSent, true);
    return r;
  };
  // Connection lost after sending: unknown, never retried.
  const lost = scripted(challenge(), new Error('socket hang up'));
  assert.equal(sent(await buy(lost)).status, 'unknown');
  assert.equal(lost.requests.length, 2);
  // 200 without settlement metadata, or with malformed metadata: unknown, body kept.
  const noReceipt = sent(await buy(scripted(challenge(), new Response('data'))));
  assert.deepEqual([noReceipt.status, 'body' in noReceipt && noReceipt.body], ['unknown', 'data']);
  const garbled = sent(
    await buy(scripted(challenge(), new Response('data', { headers: { 'PAYMENT-RESPONSE': 'e30=' } }))),
  );
  assert.match('reason' in garbled ? garbled.reason : '', /malformed|not decodable/);
  // Settlement reported, but the body fails or is too large: settlement is not lost.
  const broken = new ReadableStream({
    start(c) {
      c.error(new Error('stream reset'));
    },
  });
  const bodyFailed = sent(await buy(scripted(challenge(), new Response(broken, { headers: settledHeader }))));
  assert.equal(bodyFailed.status, 'settlement-reported');
  assert.ok(
    bodyFailed.status === 'settlement-reported' &&
      bodyFailed.settlement.transaction === SIG &&
      'bodyError' in bodyFailed,
  );
  const huge = sent(
    await buy(scripted(challenge(), new Response('x'.repeat(1_048_577), { headers: settledHeader }))),
  );
  assert.ok(huge.status === 'settlement-reported' && 'bodyError' in huge);
  // Settled, then the resource failed.
  assert.equal(
    sent(await buy(scripted(challenge(), new Response('boom', { status: 500, headers: settledHeader }))))
      .status,
    'settlement-reported-resource-failed',
  );
  // A settlement on another network is not this payment's settlement.
  const elsewhere = {
    'PAYMENT-RESPONSE': encodePaymentResponseHeader({
      success: true,
      transaction: SIG,
      network: SOLANA_MAINNET,
    }),
  };
  assert.equal(
    sent(await buy(scripted(challenge(), new Response('data', { headers: elsewhere })))).status,
    'unknown',
  );
});

test('refusals, failed settlements and failed handlers against the real middleware', async () => {
  const cases: [string, ReturnType<typeof facilitator>, string][] = [
    [
      'verify fails',
      facilitator({ verify: { isValid: false, invalidReason: 'insufficient_funds' } }),
      'rejected',
    ],
    [
      'settle fails, no transaction',
      facilitator({
        settle: {
          success: false,
          errorReason: 'transaction_failed',
          transaction: '',
          network: SOLANA_DEVNET,
        },
      }),
      'rejected',
    ],
    [
      'settle fails after producing a transaction',
      facilitator({
        settle: {
          success: false,
          errorReason: 'confirmation_timeout',
          transaction: SIG,
          network: SOLANA_DEVNET,
        },
      }),
      'unknown',
    ],
  ];
  for (const [name, f, status] of cases) {
    await withServer(f.client, async (url) => {
      const r = await purchase(url, TERMS, BUYER.address, craftedCreator().create);
      assert.equal(r.status, status, name);
      assert.equal(r.paymentPayloadSent, true, name);
      assert.ok(!('body' in r), `${name}: the resource must not be released`);
    });
  }
  // A handler that fails: the middleware cancels settlement and passes the error through.
  const f = facilitator();
  await withServer(
    f.client,
    async (url) => {
      const r = await purchase(url, TERMS, BUYER.address, craftedCreator().create);
      assert.deepEqual([r.status, f.calls.verify, f.calls.settle], ['unknown', 1, 0]);
    },
    (_req, res) => {
      res.status(500).json({ error: 'down' });
    },
  );
});

test('option selection validates every field and picks the cheapest', () => {
  const terms = parsePaymentTerms(TERMS);
  const required = (accepts: unknown[]): PaymentRequired => ({
    x402Version: 2,
    resource: { url: 'https://api.test/r' },
    accepts: accepts as PaymentRequirements[],
  });
  const bad: [Partial<PaymentRequirements>, RegExp][] = [
    [{ network: 'eip155:84532' }, /network/],
    [{ network: SOLANA_MAINNET }, /network/],
    [{ scheme: 'upto' }, /scheme/],
    [{ asset: 'So11111111111111111111111111111111111111112' }, /asset/],
    [{ payTo: OTHER }, /recipient/],
    [{ amount: '1.5' }, /integer/],
    [{ amount: '1001' }, /above the maximum/],
    [{ amount: '0' }, /from 1/],
    [{ amount: (U64_MAX + 1n).toString() }, /from 1/],
    [{ extra: {} }, /feePayer/],
    [{ extra: { feePayer: BUYER.address } }, /fee payer is the buyer/],
    [{ maxTimeoutSeconds: 0 }, /maxTimeoutSeconds/],
    [{ maxTimeoutSeconds: 3601 }, /maxTimeoutSeconds/],
  ];
  for (const [change, reason] of bad) {
    const r = selectPaymentOption(required([{ ...REQUIREMENT, ...change }]), terms, BUYER.address);
    assert.ok(
      'reasons' in r && reason.test(r.reasons.join()),
      `${String(reason)}: ${'reasons' in r ? r.reasons.join() : 'selected'}`,
    );
  }
  const r = selectPaymentOption(
    required([
      { ...REQUIREMENT, amount: '900' },
      { ...REQUIREMENT, amount: '500' },
      { ...REQUIREMENT, amount: '2000' },
    ]),
    terms,
    BUYER.address,
  );
  assert.ok('selected' in r && r.selected.amount === '500' && Object.isFrozen(r.selected.extra));
});

test('seller configuration is validated before serving', () => {
  const route = {
    path: '/market-data',
    network: SOLANA_DEVNET,
    asset: DEVNET_USDC,
    amount: '1000',
    recipient: PAY_TO,
    description: 'x',
  };
  const f = facilitator().client;
  const handler = () => {};
  for (const [change, pattern] of [
    [{ path: 'market-data' }, /path/],
    [{ path: '/a/../b' }, /path/],
    [{ path: '/a//b' }, /path/],
    [{ path: '/a b' }, /path/],
    [{ network: SOLANA_MAINNET }, /allowMainnet/],
    [{ network: 'eip155:8453' }, /network/],
    [{ amount: '0' }, /amount/],
    [{ amount: '1.5' }, /amount/],
    [{ asset: 'x' }, /asset/],
    [{ recipient: '1'.repeat(31) }, /recipient/],
    [{ maxTimeoutSeconds: 0 }, /maxTimeoutSeconds/],
    [{ description: '' }, /description/],
  ] as const) {
    assert.throws(() => createPaidApi({ ...route, ...change }, f, handler), pattern, JSON.stringify(change));
  }
  for (const url of ['http://x402.example/facilitator', 'https://user:pw@x402.example', 'nope']) {
    assert.throws(() => httpFacilitator(url), TypeError);
  }
  assert.doesNotThrow(() => httpFacilitator());
});

test('settlement verification is bound to the transaction the buyer signed', async () => {
  const tx = await paymentTx({
    payer: BUYER,
    feePayer: FEE_PAYER,
    payTo: PAY_TO,
    mint: DEVNET_USDC,
    amount: 1000n,
  });
  const balance = (owner: string, amount: string) => ({
    accountIndex: 1,
    mint: DEVNET_USDC,
    owner,
    programId: TOKEN_PROGRAMS['spl-token'],
    uiTokenAmount: { amount, decimals: 6, uiAmount: null, uiAmountString: '0' },
  });
  const meta = (
    o: { err?: unknown; received?: string; pre?: unknown; post?: unknown; inner?: unknown } = {},
  ) => ({
    err: o.err ?? null,
    preTokenBalances: o.pre === undefined ? [balance(BUYER.address, '5000'), balance(PAY_TO, '0')] : o.pre,
    postTokenBalances:
      o.post === undefined ? [balance(BUYER.address, '4000'), balance(PAY_TO, o.received ?? '1000')] : o.post,
    innerInstructions: o.inner ?? [],
    loadedAddresses: { writable: [], readonly: [] },
  });
  const rpcFor = (transactionMeta: unknown, wire = tx.landed) =>
    fakeRpc({
      getTransaction: () =>
        transactionMeta === null
          ? null
          : {
              slot: 5n,
              blockTime: null,
              meta: transactionMeta,
              transaction: b64(Buffer.from(wire, 'base64')),
              version: 0,
            },
    });
  const expected: SettlementExpectation = {
    payer: BUYER.address,
    recipient: PAY_TO,
    asset: DEVNET_USDC,
    amount: '1000',
    signedTransaction: tx.buyerSigned,
  };
  const failing = async (
    transactionMeta: unknown,
    pattern: RegExp,
    wire?: string,
    signature = tx.signature,
    expectation: SettlementExpectation = expected,
  ) => {
    const verification = await verifySettlement(rpcFor(transactionMeta, wire), signature, expectation);
    assert.equal(verification.verified, false, String(pattern));
    const failures = verification.checks
      .filter((check) => !check.ok)
      .map((check) => `${check.name}: ${check.detail}`);
    assert.match(failures.join('; '), pattern);
  };

  const verified = await verifySettlement(rpcFor(meta()), tx.signature, expected);
  assert.deepEqual(
    [verified.verified, verified.commitment],
    [true, 'finalized'],
    JSON.stringify(verified.checks),
  );
  await failing(null, /transaction found/);
  await failing(meta({ err: { InstructionError: [1, { Custom: 1n }] } }), /transaction succeeded/);
  await failing(meta({ received: '999' }), /recipient balance/);
  await failing(meta({ pre: null }), /token balance metadata/);
  await failing(meta({ post: [balance(BUYER.address, '4000')] }), /no balance entry for the recipient/);

  // Something ran through a cross-program invocation, for example a transfer hook.
  const cpi = [{ index: 1, instructions: [{ programIdIndex: 0, accounts: [], data: '', stackHeight: 2 }] }];
  await failing(meta({ inner: cpi }), /no cross-program invocations: 1 inner/);

  // An unrelated transaction whose balance changes match is rejected on two grounds.
  const unrelated = await paymentTx({
    payer: BUYER,
    feePayer: FEE_PAYER,
    payTo: PAY_TO,
    mint: DEVNET_USDC,
    amount: 1000n,
    extra: [
      {
        programAddress: TOKEN_PROGRAMS['spl-token'],
        accounts: [{ address: OTHER, role: AccountRole.WRITABLE }],
        data: Uint8Array.of(9),
      },
    ],
  });
  await failing(
    meta(),
    /is the transaction the buyer signed: message differs/,
    unrelated.landed,
    unrelated.signature,
  );
  await failing(meta(), /single exact transfer: .*found 2/, unrelated.landed, unrelated.signature, {
    ...expected,
    signedTransaction: unrelated.buyerSigned,
  });

  // Same message, but the buyer signature the caller holds is not the one that landed.
  const tampered = Buffer.from(tx.buyerSigned, 'base64');
  tampered[1 + 64] = (tampered[1 + 64] ?? 0) ^ 1; // first byte of signature slot 1, the buyer's
  await failing(meta(), /buyer signature differs/, tx.landed, tx.signature, {
    ...expected,
    signedTransaction: tampered.toString('base64'),
  });

  // The RPC must return the transaction the signature names.
  await failing(meta(), /signature identifies/, tx.landed, SIG);

  // Settlement of a purchase cannot be claimed without the transaction the buyer signed.
  const withoutSignedTransaction = {
    payer: BUYER.address,
    recipient: PAY_TO,
    asset: DEVNET_USDC,
    amount: '1000',
  };
  await assert.rejects(
    verifySettlement(
      rpcFor(meta()),
      tx.signature,
      withoutSignedTransaction as unknown as SettlementExpectation,
    ),
    TypeError,
  );
  for (const bad of [{ amount: '0' }, { amount: '1.5' }, { payer: 'x' }, { asset: '1'.repeat(31) }]) {
    await assert.rejects(
      verifySettlement(rpcFor(meta()), tx.signature, { ...expected, ...bad }),
      Error,
      JSON.stringify(bad),
    );
  }
  await assert.rejects(verifySettlement(rpcFor(meta()), 'nope', expected), TypeError);
});
