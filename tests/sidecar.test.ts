// Offline sidecar, signing and operator-route tests against revision 53e4e42 wire contracts.
// Test keys and stubs are not hardware attestation or a real sidecar.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AccountRole,
  appendTransactionMessageInstruction,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPair,
  generateKeyPairSigner,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  type Address,
  type Instruction,
} from '@solana/kit';
import { getAddMemoInstruction } from '@solana-program/memo';
import { getSysvarSlotHashesEncoder } from '@solana/sysvars';
import { getSlotHashNonce, VERIFIER_PROGRAM_ID } from '../confidential-compute/index.ts';
import {
  createSidecarClient,
  getSidecarStatus,
  requestAttestedSignature,
  verifySidecarIdentity,
} from '../confidential-compute/runtime.ts';
import { signerRecordAddress } from '../confidential-compute/accounts.ts';
import { parseSidecarStatus, SidecarHttpError } from '../confidential-compute/sidecar.ts';
import { createSidecarOperator } from '../confidential-compute/enrollment.ts';
import { PACKET_DATA_SIZE } from '../solana/message.ts';
import {
  account,
  addressOf,
  attestedSignerRecord,
  BLOCKHASH,
  clockBytes,
  fakeRpc,
  filled,
  jsonResponse,
  stubFetch,
  SYSVAR,
  type FetchCall,
} from './helpers.ts';

const URL_ = 'http://127.0.0.1:8080';
const MEASUREMENT = 'ab'.repeat(48);
const workloadKeys = await generateKeyPair();
const WORKLOAD = await getAddressFromPublicKey(workloadKeys.publicKey);
const otherKeys = await generateKeyPair();
const FEE_PAYER = addressOf(filled(21));

function statusBody(overrides: Record<string, unknown> = {}) {
  return {
    enclave_mode: 'amd_sev_snp',
    public_key: WORKLOAD,
    attestation_status: 'active',
    current_slot: 500,
    current_unix_timestamp: 1_700_000_000,
    remaining_seconds: 3600,
    registered_slot: 400,
    expires_slot: 216_400,
    expires_unix_timestamp: 1_700_003_600,
    remaining_slots: 215_900,
    ...overrides,
  };
}

test('status: each upstream session state parses, and the sidecar URL must be loopback', async () => {
  for (const state of ['active', 'simulated', 'unattested', 'expired', 'unknown']) {
    const status = parseSidecarStatus(statusBody({ attestation_status: state }));
    assert.equal(status.attestationStatus, state);
    assert.equal(status.publicKey, WORKLOAD);
    assert.equal(status.expiresSlot, 216_400n);
  }
  const dryRun = parseSidecarStatus(
    statusBody({
      enclave_mode: 'mock',
      attestation_status: 'simulated',
      current_slot: null,
      remaining_slots: null,
    }),
  );
  assert.deepEqual([dryRun.enclaveMode, dryRun.currentSlot], ['mock', null]);

  for (const url of ['http://127.0.0.1:8080', 'http://[::1]:9000/']) assert.ok(createSidecarClient({ url }));
  for (const url of [
    'https://127.0.0.1:8080',
    'http://localhost:8080',
    'http://10.0.0.5:8080',
    'http://0.0.0.0:8080',
    'http://user:pw@127.0.0.1:8080',
    'http://127.0.0.1:8080/v1',
    'http://127.0.0.1:8080/?x=1',
    'not a url',
  ]) {
    assert.throws(() => createSidecarClient({ url }), /sidecar URL/, url);
  }
});

test('status: malformed, mistyped and self-contradictory bodies are refused', () => {
  const cases: [unknown, RegExp][] = [
    ['active', /not a JSON object/],
    [statusBody({ enclave_mode: 'sgx' }), /enclave_mode/],
    [statusBody({ attestation_status: 'trusted' }), /attestation_status/],
    [statusBody({ public_key: 'not-a-key' }), /public_key/],
    [statusBody({ expires_slot: -1 }), /expires_slot/],
    [statusBody({ current_slot: 1.5 }), /current_slot/],
    [statusBody({ expires_slot: 2 ** 60 }), /expires_slot/],
    [statusBody({ remaining_seconds: '3600' }), /remaining_seconds/],
    [statusBody({ expires_slot: null }), /claims active/],
    [statusBody({ current_slot: 216_401 }), /claims active/],
    [statusBody({ current_unix_timestamp: 1_700_003_600 }), /claims active/],
    [statusBody({ current_unix_timestamp: -5 }), /claims active/],
  ];
  for (const [body, pattern] of cases) assert.throws(() => parseSidecarStatus(body), pattern);
});

test('status: HTTP errors carry the sidecar reason with URLs removed; no credentials are sent', async () => {
  const calls: FetchCall[] = [];
  const fetch = stubFetch(
    () => jsonResponse(503, { error: 'RPC http://rpc.example/key=abc unavailable' }),
    calls,
  );
  await assert.rejects(getSidecarStatus(createSidecarClient({ url: URL_, fetch })), (error) => {
    assert.ok(error instanceof SidecarHttpError);
    assert.equal(error.status, 503);
    assert.doesNotMatch(error.reason, /rpc\.example|abc/);
    return true;
  });
  assert.deepEqual([calls[0]?.url, calls[0]?.method], [`${URL_}/v1/status`, 'GET']);
  assert.equal(calls[0]?.headers.authorization, undefined);
});

test('status: redirects, oversized bodies, deadlines and caller cancellation over a real loopback socket', async () => {
  let mode = 'redirect';
  const server = createServer((request, response) => {
    if (mode === 'redirect') {
      response.writeHead(302, { location: 'http://127.0.0.1:1/v1/status' }).end();
    } else if (mode === 'large') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(`"${'x'.repeat(20_000)}"`);
    } else {
      request.on('close', () => response.destroy()); // never answers
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = createSidecarClient({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  try {
    // fetch hides the reason in `cause`; the client surfaces it.
    await assert.rejects(getSidecarStatus(client), /sidecar request failed: .*redirect/i);
    mode = 'large';
    await assert.rejects(getSidecarStatus(client), /larger than 8192 bytes/);
    mode = 'hang';
    await assert.rejects(getSidecarStatus(client, { timeoutMs: 50 }), /abort|timeout/i);
    const cancel = new AbortController();
    const pending = getSidecarStatus(client, { signal: cancel.signal });
    cancel.abort();
    await assert.rejects(pending, /abort/i);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function chainWithRecord(
  record: Partial<Parameters<typeof attestedSignerRecord>[0]> & { present?: boolean },
) {
  const [, bump] = await signerRecordAddress(WORKLOAD);
  const data = attestedSignerRecord({
    signer: WORKLOAD,
    bump,
    measurement: Buffer.from(MEASUREMENT, 'hex'),
    expiresSlot: 216_400n,
    expiresUnix: 1_700_003_600n,
    ...record,
  });
  return fakeRpc({
    getMultipleAccounts: () => ({
      context: { slot: 600n },
      value: [
        record.present === false ? null : account(VERIFIER_PROGRAM_ID, data),
        account(SYSVAR, clockBytes(550n, 1_700_000_100n)),
      ],
    }),
  });
}

test('identity: the sidecar claim, its backend and the on-chain record are separate checks', async () => {
  const expected = { platform: 'amd-sev-snp', measurement: MEASUREMENT };
  const active = parseSidecarStatus(statusBody());

  const ok = await verifySidecarIdentity(await chainWithRecord({}), active, expected);
  assert.deepEqual(
    [ok.verified, ok.sidecarReportsActive, ok.backendMatches, ok.trust.verified],
    [true, true, true, true],
  );
  assert.equal(ok.consumerSigningSupported, true);

  const simulated = parseSidecarStatus(statusBody({ attestation_status: 'simulated' }));
  const sim = await verifySidecarIdentity(await chainWithRecord({}), simulated, expected);
  assert.equal(sim.verified, false);
  assert.match(sim.failures.join(), /reports simulated/);

  // A Nitro sidecar presenting an AMD record (or the reverse) is not the identity you expect.
  const nitro = parseSidecarStatus(statusBody({ enclave_mode: 'aws_nitro' }));
  const mismatch = await verifySidecarIdentity(await chainWithRecord({}), nitro, expected);
  assert.deepEqual(
    [mismatch.verified, mismatch.backendMatches, mismatch.trust.verified],
    [false, false, true],
  );

  const wrongMeasurement = await verifySidecarIdentity(
    await chainWithRecord({ measurement: filled(1, 48) }),
    active,
    expected,
  );
  assert.match(wrongMeasurement.failures.join(), /measurement does not match/);

  const missing = await verifySidecarIdentity(await chainWithRecord({ present: false }), active, expected);
  assert.equal(missing.verified, false);
  assert.match(missing.failures.join(), /record exists/);

  const expired = await verifySidecarIdentity(await chainWithRecord({ expiresSlot: 540n }), active, expected);
  assert.match(expired.failures.join(), /expired at slot 540/);

  const gcp = await verifySidecarIdentity(
    await chainWithRecord({ platform: 3 }),
    parseSidecarStatus(statusBody({ enclave_mode: 'gcp_confidential_space' })),
    { platform: 'gcp-confidential-space', measurement: MEASUREMENT },
  );
  assert.deepEqual([gcp.verified, gcp.consumerSigningSupported], [true, false]);
});

async function unsignedTransaction(
  o: { version?: 'legacy' | 0 | 1; coSigner?: boolean; feePayer?: Address } = {},
) {
  const coSigner = await generateKeyPairSigner();
  const instruction: Instruction = {
    programAddress: VERIFIER_PROGRAM_ID,
    accounts: [
      { address: WORKLOAD, role: AccountRole.READONLY_SIGNER },
      ...(o.coSigner ? [{ address: coSigner.address, role: AccountRole.READONLY_SIGNER }] : []),
    ],
    data: Uint8Array.of(246, 249, 100, 14, 102, 116, 92, 145),
  };
  const lifetime = { blockhash: BLOCKHASH, lastValidBlockHeight: 100n };
  const feePayer = o.feePayer ?? FEE_PAYER;
  const compiled =
    o.version === 'legacy'
      ? compileTransaction(
          pipe(
            createTransactionMessage({ version: 'legacy' }),
            (m) => setTransactionMessageFeePayer(feePayer, m),
            (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
            (m) => appendTransactionMessageInstruction(instruction, m),
          ),
        )
      : o.version === 1
        ? compileTransaction(
            pipe(
              createTransactionMessage({ version: 1 }),
              (m) => setTransactionMessageFeePayer(feePayer, m),
              (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
              (m) => appendTransactionMessageInstruction(instruction, m),
            ),
          )
        : compileTransaction(
            pipe(
              createTransactionMessage({ version: 0 }),
              (m) => setTransactionMessageFeePayer(feePayer, m),
              (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
              (m) => appendTransactionMessageInstruction(instruction, m),
            ),
          );
  const transaction = o.coSigner ? await partiallySignTransaction([coSigner.keyPair], compiled) : compiled;
  return { wire: getBase64EncodedWireTransaction(transaction), coSigner: coSigner.address };
}

type Tamper = 'none' | 'message' | 'wrong-key' | 'drop-cosigner' | 'misreport';

function signingSidecar(tamper: Tamper, calls: FetchCall[] = []) {
  return stubFetch(async (call) => {
    const { transaction } = JSON.parse(call.body ?? '{}') as { transaction: string };
    const decoded = getTransactionDecoder().decode(Buffer.from(transaction, 'base64'));
    const messageBytes = Uint8Array.from(decoded.messageBytes);
    // The last instruction-data byte; the final byte of a v0 message is its lookup-table count.
    const dataByte = messageBytes.length - 2;
    if (tamper === 'message') messageBytes[dataByte] = (messageBytes[dataByte] ?? 0) ^ 1;
    const key = tamper === 'wrong-key' ? otherKeys : workloadKeys;
    const signature = await signBytes(key.privateKey, messageBytes);
    const slots = Object.entries(decoded.signatures).map(([address, existing]) => {
      if (address === WORKLOAD) return signature;
      return tamper === 'drop-cosigner' && address !== FEE_PAYER ? null : existing;
    });
    const reported = tamper === 'misreport' ? new Uint8Array(64).fill(7) : signature;
    return jsonResponse(200, {
      signature: getBase58Decoder().decode(reported),
      transaction: Buffer.from(wireBytes(slots, messageBytes)).toString('base64'),
    });
  }, calls);
}

function wireBytes(slots: (Uint8Array | null)[], messageBytes: Uint8Array): Uint8Array {
  return Buffer.concat([
    Uint8Array.of(slots.length),
    ...slots.map((s) => s ?? new Uint8Array(64)),
    messageBytes,
  ]);
}

test('signing: the workload signature is added, verified, and every other slot is preserved', async () => {
  for (const version of ['legacy', 0] as const) {
    const calls: FetchCall[] = [];
    const { wire, coSigner } = await unsignedTransaction({ version, coSigner: true });
    const client = createSidecarClient({ url: URL_, fetch: signingSidecar('none', calls) });
    const signed = await requestAttestedSignature(client, wire, WORKLOAD);
    assert.equal(signed.signer, WORKLOAD);
    const result = getTransactionDecoder().decode(Buffer.from(signed.signedTransaction, 'base64'));
    const before = getTransactionDecoder().decode(Buffer.from(wire, 'base64'));
    assert.deepEqual(result.messageBytes, before.messageBytes);
    assert.deepEqual(result.signatures[coSigner], before.signatures[coSigner]);
    assert.equal(result.signatures[FEE_PAYER], null); // the fee payer signs afterwards
    // Upstream's request contract: POST /v1/sign with { transaction } and nothing else.
    assert.deepEqual([calls[0]?.url, calls[0]?.method], [`${URL_}/v1/sign`, 'POST']);
    assert.deepEqual(JSON.parse(calls[0]?.body ?? ''), { transaction: wire });
    assert.equal(calls[0]?.headers.authorization, undefined);
  }
});

test('signing: a changed message, wrong key, dropped signature or misreported signature is refused', async () => {
  const { wire } = await unsignedTransaction({ coSigner: true });
  const cases: [Tamper, RegExp][] = [
    ['message', /different message/],
    ['wrong-key', /not a valid signature/],
    ['drop-cosigner', /changed the signature slot/],
    ['misreport', /does not carry the reported signature/],
  ];
  for (const [tamper, pattern] of cases) {
    const client = createSidecarClient({ url: URL_, fetch: signingSidecar(tamper) });
    await assert.rejects(requestAttestedSignature(client, wire, WORKLOAD), pattern, tamper);
  }
  const malformed = createSidecarClient({
    url: URL_,
    fetch: stubFetch(() => jsonResponse(200, { signature: 'x' })),
  });
  await assert.rejects(requestAttestedSignature(malformed, wire, WORKLOAD), /malformed/);
});

test('signing: unsupported formats and unsignable transactions are refused before anything is sent', async () => {
  const calls: FetchCall[] = [];
  const client = createSidecarClient({ url: URL_, fetch: signingSidecar('none', calls) });
  const v1 = await unsignedTransaction({ version: 1 });
  await assert.rejects(requestAttestedSignature(client, v1.wire, WORKLOAD), /unsupported transaction format/);

  const asFeePayer = await unsignedTransaction({ feePayer: WORKLOAD });
  await assert.rejects(
    requestAttestedSignature(client, asFeePayer.wire, WORKLOAD),
    /must not be the fee payer/,
  );

  const plain = await unsignedTransaction();
  await assert.rejects(
    requestAttestedSignature(client, plain.wire, addressOf(filled(40))),
    /not a required signer/,
  );
  await assert.rejects(requestAttestedSignature(client, `${plain.wire}!`, WORKLOAD), /base64/);

  // A memo on its own, like any tool call that never reaches the verifier.
  const memoOnly = compileTransaction(
    pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(FEE_PAYER, m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 1n }, m),
      (m) =>
        appendTransactionMessageInstruction(
          getAddMemoInstruction({ memo: 'tool call', signers: [createNoopSigner(WORKLOAD)] }),
          m,
        ),
    ),
  );
  await assert.rejects(
    requestAttestedSignature(client, getBase64EncodedWireTransaction(memoOnly), WORKLOAD),
    /call the verifier program/,
  );
  // The default verifier is not the one a caller configured.
  await assert.rejects(
    requestAttestedSignature(client, plain.wire, WORKLOAD, { verifierProgramId: addressOf(filled(41)) }),
    /call the verifier program/,
  );

  // The fee payer has already signed: upstream's count check would refuse it.
  const payer = await generateKeyPairSigner();
  const presigned = await unsignedTransaction({ feePayer: payer.address });
  const signedByPayer = await partiallySignTransaction(
    [payer.keyPair],
    getTransactionDecoder().decode(Buffer.from(presigned.wire, 'base64')),
  );
  await assert.rejects(
    requestAttestedSignature(client, getBase64EncodedWireTransaction(signedByPayer), WORKLOAD),
    /fee payer has already signed/,
  );

  // Address lookup tables: loaded identities are not in the message, and upstream refuses them.
  const lookupTable = addressOf(filled(50));
  const readonly = addressOf(filled(51));
  const withLookup = compileTransaction(
    compressTransactionMessageUsingAddressLookupTables(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayer(FEE_PAYER, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 1n }, m),
        (m) =>
          appendTransactionMessageInstruction(
            {
              programAddress: VERIFIER_PROGRAM_ID,
              accounts: [
                { address: WORKLOAD, role: AccountRole.READONLY_SIGNER },
                { address: readonly, role: AccountRole.READONLY },
              ],
              data: Uint8Array.of(1),
            },
            m,
          ),
      ),
      { [lookupTable]: [readonly] },
    ),
  );
  await assert.rejects(
    requestAttestedSignature(client, getBase64EncodedWireTransaction(withLookup), WORKLOAD),
    /lookup tables/,
  );

  const oversized = Buffer.alloc(PACKET_DATA_SIZE + 1).toString('base64');
  await assert.rejects(requestAttestedSignature(client, oversized, WORKLOAD), /packet holds 1232/);
  assert.equal(calls.length, 0);
});

test('signing: dry-run, unattested and expired sessions surface as typed refusals', async () => {
  const { wire } = await unsignedTransaction();
  for (const reason of [
    'dry-run attestation is simulated; signing is disabled',
    'enclave session is not attested',
    'attestation_expired',
  ]) {
    const client = createSidecarClient({
      url: URL_,
      fetch: stubFetch(() => jsonResponse(403, { error: reason })),
    });
    await assert.rejects(requestAttestedSignature(client, wire, WORKLOAD), (error) => {
      assert.ok(error instanceof SidecarHttpError);
      assert.deepEqual([error.status, error.reason], [403, reason]);
      return true;
    });
  }
});

test('operator: the token comes from a file, is sent only as a bearer header, and never surfaces', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-operator-'));
  const token = 'a'.repeat(20) + 'B-c_d'.repeat(4);
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${token}\n`);
  try {
    for (const [content, pattern] of [
      ['short', /32 to 128 URL-safe/],
      [`${'x'.repeat(40)} `, /32 to 128 URL-safe/],
      ['y'.repeat(300), /too large/],
    ] as const) {
      const bad = join(dir, 'bad');
      writeFileSync(bad, content);
      assert.throws(
        () => createSidecarOperator({ tokenFile: bad }),
        (error: Error) => {
          assert.match(error.message, pattern);
          assert.ok(!error.message.includes(content.trim()));
          return true;
        },
      );
    }
    assert.throws(() => createSidecarOperator({ tokenFile: join(dir, 'missing') }), /missing/);

    const calls: FetchCall[] = [];
    const answers: Record<string, Response> = {
      '/v1/attest': jsonResponse(200, {
        success: true,
        simulated: true,
        public_key: WORKLOAD,
        nonce_slot: 77,
        expires_slot: 216_077,
        expires_unix_timestamp: null,
      }),
      '/v1/renew': jsonResponse(200, {
        success: true,
        simulated: false,
        previous_key: WORKLOAD,
        new_key: FEE_PAYER,
        expires_slot: 216_100,
      }),
    };
    const operator = createSidecarOperator({
      tokenFile,
      url: URL_,
      fetch: stubFetch((call) => answers[new URL(call.url).pathname] ?? jsonResponse(404, {}), calls),
    });
    assert.equal(JSON.stringify(operator), '{}');
    const attested = await operator.attest();
    assert.deepEqual(attested, {
      status: 'enrolled',
      simulated: true,
      publicKey: WORKLOAD,
      expiresSlot: 216_077n,
      nonceSlot: 77n,
      expiresUnixTimestamp: null,
    });
    const rotated = await operator.renew();
    assert.equal(rotated.status, 'rotated');
    for (const call of calls) {
      assert.equal(call.method, 'POST');
      assert.equal(call.headers.authorization, `Bearer ${token}`);
      assert.ok(!call.url.includes(token));
    }
    assert.ok(
      !JSON.stringify([attested, rotated], (_k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(
        token,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('operator: refusals, cooldowns, failures and lost responses are reported, never retried', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cc-operator-'));
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'z'.repeat(64));
  try {
    const outcome = async (respond: () => Response | Promise<Response>) => {
      const calls: FetchCall[] = [];
      const operator = createSidecarOperator({ tokenFile, url: URL_, fetch: stubFetch(respond, calls) });
      const result = await operator.attest();
      assert.equal(calls.length, 1); // exactly one request, whatever happened
      return result;
    };
    // Redaction is deliberately eager: upstream's literal "bearer token" is masked too.
    const refused = await outcome(() => jsonResponse(401, { error: 'operator bearer token required' }));
    assert.deepEqual([refused.status, 'httpStatus' in refused && refused.httpStatus], ['refused', 401]);
    assert.equal(
      (await outcome(() => jsonResponse(403, { error: 'HTTP enrollment is disabled' }))).status,
      'refused',
    );
    assert.deepEqual(await outcome(() => jsonResponse(429, { error: 'busy' }, { 'retry-after': '120' })), {
      status: 'rate-limited',
      retryAfterSeconds: 120,
    });
    assert.deepEqual(await outcome(() => jsonResponse(429, { error: 'busy' })), {
      status: 'rate-limited',
      retryAfterSeconds: null,
    });
    const failed = await outcome(() => jsonResponse(500, { error: 'consume confirmed; close failed' }));
    assert.deepEqual(
      [failed.status, 'reason' in failed && failed.reason],
      ['failed', 'consume confirmed; close failed'],
    );
    const lost = await outcome(() => Promise.reject(new TypeError('socket hang up')));
    assert.equal(lost.status, 'unknown');
    assert.equal((await outcome(() => jsonResponse(200, { success: 'yes' }))).status, 'unknown');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nonce: the newest SlotHashes entry, refused when stale, foreign or empty', async () => {
  const hash = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';
  const sysvar = (entries: { slot: bigint; hash: string }[], owner = SYSVAR, contextSlot = 1_000n) =>
    fakeRpc({
      getAccountInfo: () => ({
        context: { slot: contextSlot },
        value: account(owner, Uint8Array.from(getSysvarSlotHashesEncoder().encode(entries as never))),
      }),
    });
  const nonce = await getSlotHashNonce(
    sysvar([
      { slot: 998n, hash },
      { slot: 997n, hash },
    ]),
  );
  assert.deepEqual([nonce.slot, nonce.contextSlot, nonce.slotHash.length], [998n, 1_000n, 32]);
  await assert.rejects(getSlotHashNonce(sysvar([{ slot: 849n, hash }])), /not fresh/);
  await assert.rejects(getSlotHashNonce(sysvar([{ slot: 1_001n, hash }])), /not fresh/);
  await assert.rejects(getSlotHashNonce(sysvar([{ slot: 998n, hash }], addressOf(filled(3)))), /malformed/);
  await assert.rejects(getSlotHashNonce(sysvar([])), /empty/);
});
