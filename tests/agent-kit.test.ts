// Offline: the Solana Agent Kit adapter. Actions here have Agent Kit 2.0.10's shape and genuine
// zod 3 schemas (zod/v3, as Agent Kit uses); their handlers are stubs. Agent Kit itself is not
// installed. FETCH_PRICE_FAILURE is the response plugin-token 2.0.9 returned live on 2026-11-30.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { z as z3 } from 'zod/v3';
import { agentKitTool, createReadOnlyAgentKitWallet } from '../tools/agent-kit.ts';
import { createRegistry, runTool } from '../tools/index.ts';
import { READ_ONLY_SOLANA_TOOLS } from '../tools/solana.ts';
import { delay, fakeRpc } from './helpers.ts';

const OWNER = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const FETCH_PRICE_FAILURE = {
  status: 'error',
  message: 'Failed to fetch price: Price fetch failed: Not Found',
};

interface StubAgent {
  wallet: unknown;
  config: Record<string, unknown>;
  evmWallet?: unknown;
}

const readOnlyAgent = (): StubAgent => ({
  wallet: createReadOnlyAgentKitWallet({ toBase58: () => OWNER }),
  config: {},
});

function action(handler: (agent: StubAgent, input: Record<string, unknown>) => Promise<unknown>) {
  return {
    name: 'BALANCE_ACTION',
    similes: ['check balance'],
    description: 'Get the balance of a Solana wallet\n  or token account.',
    examples: [],
    schema: z3.object({ tokenAddress: z3.string().optional(), decimals: z3.number().int().default(9) }),
    handler,
  };
}

const balanceInput = z.strictObject({ tokenAddress: z.string().max(64).optional() });

test('one explicitly selected action registers beside the Solana tools and runs with validated input', async () => {
  const seen: Record<string, unknown>[] = [];
  const agent = readOnlyAgent();
  const tool = agentKitTool({
    agent,
    action: action(async (received, input) => {
      assert.equal(received, agent);
      seen.push(input);
      return { status: 'success', balance: 1.5, token: 'SOL' };
    }),
    name: 'agent_kit_balance',
    input: balanceInput,
    effect: 'read',
  });
  const registry = createRegistry([...READ_ONLY_SOLANA_TOOLS, tool]);
  const definition = registry.definitions.find((d) => d.name === 'agent_kit_balance');
  assert.equal(definition?.description, 'Get the balance of a Solana wallet or token account.');
  assert.deepEqual(Object.keys((definition?.inputSchema.properties ?? {}) as object), ['tokenAddress']);

  const context = { rpc: fakeRpc({}) };
  const result = await runTool(registry, 'agent_kit_balance', '{}', context);
  assert.deepEqual(result, { ok: true, result: { status: 'success', balance: 1.5, token: 'SOL' } });
  assert.deepEqual(seen, [{ decimals: 9 }]); // the action's own schema applied its default

  // Your schema is the model boundary: an unknown key never reaches the action.
  const extra = await runTool(registry, 'agent_kit_balance', JSON.stringify({ to: OWNER }), context);
  assert.match(extra.ok ? '' : extra.error, /Unrecognized key/);
  assert.equal(seen.length, 1);
});

test("arguments your schema allows but the action's own schema refuses never reach the handler", async () => {
  let called = false;
  const strictAction = {
    ...action(async () => {
      called = true;
      return { status: 'success' };
    }),
    schema: z3.object({ tokenAddress: z3.string().length(44) }),
  };
  const tool = agentKitTool({
    agent: readOnlyAgent(),
    action: strictAction,
    name: 'agent_kit_balance',
    input: balanceInput,
    effect: 'read',
  });
  const result = await runTool(
    createRegistry([tool]),
    'agent_kit_balance',
    JSON.stringify({ tokenAddress: 'short' }),
    {},
  );
  assert.match(result.ok ? '' : result.error, /do not satisfy BALANCE_ACTION's own schema/);
  assert.equal(called, false);
});

test('consequential actions fail on the read-only wallet; anything but a read-only declaration is refused', async () => {
  const transfer = {
    ...action(async (agent) => {
      const wallet = agent.wallet as { signTransaction(tx: unknown): Promise<unknown> };
      await wallet.signTransaction({});
      return { status: 'success', signature: 'never' };
    }),
    name: 'TRANSFER',
  };
  // Even when someone mislabels a transfer as read-only, the wallet cannot sign it.
  const mislabelled = agentKitTool({
    agent: readOnlyAgent(),
    action: transfer,
    name: 'transfer',
    input: z.strictObject({}),
    effect: 'read',
  });
  const result = await runTool(createRegistry([mislabelled]), 'transfer', '{}', {});
  assert.match(result.ok ? '' : result.error, /read-only Agent Kit wallet/);

  const options = { agent: readOnlyAgent(), action: transfer, name: 'transfer', input: z.strictObject({}) };
  for (const effect of ['sign', 'submit', 'build-transaction', 'external']) {
    assert.throws(() => agentKitTool({ ...options, effect: effect as 'read' }), /only read-only/);
  }
});

test('agents with a funded or EVM wallet, or no wallet, and objects that are not actions are refused', () => {
  const read = action(async () => ({ status: 'success' }));
  const base = { action: read, name: 'agent_kit_balance', input: balanceInput, effect: 'read' as const };
  const funded = { wallet: { publicKey: OWNER, signTransaction: async (tx: unknown) => tx }, config: {} };
  assert.throws(() => agentKitTool({ ...base, agent: funded }), /createReadOnlyAgentKitWallet/);
  assert.throws(() => agentKitTool({ ...base, agent: { config: {} } }), /createReadOnlyAgentKitWallet/);
  assert.throws(() => agentKitTool({ ...base, agent: { ...readOnlyAgent(), evmWallet: {} } }), /EVM wallet/);
  // A copy of a read-only wallet is not one: only wallets the factory made are recognised.
  assert.throws(
    () =>
      agentKitTool({ ...base, agent: { wallet: { ...createReadOnlyAgentKitWallet(OWNER) }, config: {} } }),
    /createReadOnlyAgentKitWallet/,
  );
  for (const notAnAction of [
    null,
    {},
    { ...read, handler: 'run' },
    { ...read, schema: {} },
    { ...read, name: '' },
  ]) {
    assert.throws(
      () => agentKitTool({ ...base, agent: readOnlyAgent(), action: notAnAction }),
      /not an Agent Kit action/,
    );
  }
  assert.throws(() => agentKitTool({ ...base, agent: readOnlyAgent(), description: ' ' }), /description/);
});

test('duplicate names are refused by the registry, including clashes with the Solana tools', () => {
  const make = (name: string) =>
    agentKitTool({
      agent: readOnlyAgent(),
      action: action(async () => ({})),
      name,
      input: balanceInput,
      effect: 'read',
    });
  assert.throws(
    () => createRegistry([make('agent_kit_balance'), make('agent_kit_balance')]),
    /duplicate tool/,
  );
  assert.throws(() => createRegistry([...READ_ONLY_SOLANA_TOOLS, make('get_sol_balance')]), /duplicate tool/);
  assert.throws(() => createRegistry([make('BALANCE_ACTION')]), /invalid tool name/);
});

test('provider failures, odd results and slow handlers come back as tool errors', async () => {
  const run = async (handler: () => Promise<unknown>, timeoutMs = 1000) => {
    const tool = agentKitTool({
      agent: readOnlyAgent(),
      action: action(handler),
      name: 'probe',
      input: balanceInput,
      effect: 'read',
    });
    return runTool(
      createRegistry([tool]),
      'probe',
      '{}',
      {},
      { maxArgumentBytes: 4096, maxResultBytes: 2048, timeoutMs },
    );
  };
  const failure = await run(async () => FETCH_PRICE_FAILURE);
  assert.deepEqual(failure, { ok: false, error: FETCH_PRICE_FAILURE.message });
  const text = await run(async () => 'ok');
  assert.match(text.ok ? '' : text.error, /non-object result/);
  const leaky = await run(async () => {
    throw new Error('GET https://api.example/v2?api_key=secret failed');
  });
  assert.doesNotMatch(leaky.ok ? '' : leaky.error, /secret|api\.example/);
  const huge = await run(async () => ({ status: 'success', data: 'x'.repeat(5000) }));
  assert.match(huge.ok ? '' : huge.error, /larger than 2048 bytes/);

  // Agent Kit handlers take no AbortSignal: the deadline returns an error and discards the result.
  let finished = false;
  const slow = await run(async () => {
    await delay(150);
    finished = true;
    return { status: 'success' };
  }, 30);
  assert.deepEqual(slow, { ok: false, error: 'tool call timed out or was cancelled' });
  await delay(200);
  assert.equal(finished, true); // it kept running; its late result went nowhere
});
