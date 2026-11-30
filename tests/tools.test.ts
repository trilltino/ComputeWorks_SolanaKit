// Offline: model-proposed tool calls and the bounded model loop. No model and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import type { ChatCompletion } from 'openai/resources/chat/completions';
import { LIMITS, runToolLoop, type ChatClient } from '../examples/starter/agent.ts';
import { getSolBalancesTool } from '../examples/starter/custom-tool.ts';
import { createRegistry, defineTool, runTool } from '../tools/index.ts';
import {
  MAX_TOKEN_ACCOUNTS_FOR_MODEL,
  READ_ONLY_SOLANA_TOOLS,
  type SolanaToolContext,
} from '../tools/solana.ts';
import { TOKEN_PROGRAMS } from '../solana/balances.ts';
import { delay, fakeRpc, type Call } from './helpers.ts';

const WALLET = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const calls: Call[] = [];
const ctx: SolanaToolContext = {
  rpc: fakeRpc({ getBalance: () => ({ context: { slot: 3n }, value: 1500000000n }) }, calls),
};
const registry = createRegistry(READ_ONLY_SOLANA_TOOLS);

test('a valid call runs the real function with the session RPC client', async () => {
  const before = calls.length;
  const r = await runTool(registry, 'get_sol_balance', JSON.stringify({ address: WALLET }), ctx);
  assert.deepEqual(r, {
    ok: true,
    result: { address: WALLET, lamports: '1500000000', sol: '1.5', slot: '3' },
  });
  assert.equal(calls.length, before + 1); // the injected client was used; none was created
});

test('malformed tool requests come back as errors, never exceptions', async () => {
  const cases: [unknown, unknown, RegExp][] = [
    ['transfer_sol', '{}', /unknown tool/],
    ['__proto__', '{}', /unknown tool/],
    ['constructor', '{}', /unknown tool/],
    ['toString', '{}', /unknown tool/],
    [42, '{}', /unknown tool/],
    ['get_sol_balance', '{address:', /not valid JSON/],
    ['get_sol_balance', { address: WALLET }, /JSON string/],
    ['get_sol_balance', '[]', /invalid arguments/],
    ['get_sol_balance', '{}', /invalid arguments: address/],
    ['get_sol_balance', JSON.stringify({ address: 42 }), /invalid arguments: address/],
    ['get_sol_balance', JSON.stringify({ address: WALLET, rpcUrl: 'https://evil.test' }), /Unrecognized key/],
    ['get_sol_balance', `{"address":"${WALLET}","__proto__":{"x":1}}`, /Unrecognized key/],
    ['get_sol_balance', JSON.stringify({ address: '1'.repeat(31) }), /not a valid Solana address/],
    ['get_sol_balance', JSON.stringify({ address: 'x'.repeat(65) }), /invalid arguments/],
    ['get_oracle_price', JSON.stringify({ feed: 'DOGE' }), /feed id/],
  ];
  for (const [name, args, pattern] of cases) {
    const r = await runTool(registry, name, args, ctx);
    assert.equal(r.ok, false, `${String(name)} ${String(args)}`);
    assert.match(r.ok ? '' : r.error, pattern, `${String(name)} ${String(args)}`);
  }
});

test('structured arguments: arrays, optional enums and their JSON Schema come from one definition', async () => {
  const withCustom = createRegistry([...READ_ONLY_SOLANA_TOOLS, getSolBalancesTool]);
  const def = withCustom.definitions.find((definition) => definition.name === 'get_sol_balances');
  assert.deepEqual(def?.inputSchema, {
    type: 'object',
    properties: {
      addresses: {
        type: 'array',
        minItems: 1,
        maxItems: 5,
        items: { type: 'string', maxLength: 64 },
        description: 'Base58 Solana addresses',
      },
      commitment: { type: 'string', enum: ['confirmed', 'finalized'], description: 'Default confirmed' },
    },
    required: ['addresses'],
    additionalProperties: false,
  });
  const ok = await runTool(
    withCustom,
    'get_sol_balances',
    JSON.stringify({ addresses: [WALLET, WALLET], commitment: 'finalized' }),
    ctx,
  );
  assert.ok(ok.ok && Array.isArray(ok.result) && ok.result.length === 2);
  for (const args of [
    { addresses: [] },
    { addresses: Array(6).fill(WALLET) },
    { addresses: [WALLET], commitment: 'processed' },
    { addresses: WALLET },
  ]) {
    assert.equal(
      (await runTool(withCustom, 'get_sol_balances', JSON.stringify(args), ctx)).ok,
      false,
      JSON.stringify(args),
    );
  }
});

test('every default tool has a closed, read-only schema', () => {
  const defs = registry.definitions;
  assert.deepEqual(defs.map((d) => d.name).sort(), [
    'get_oracle_price',
    'get_sol_balance',
    'get_token_balances',
    'get_token_price',
  ]);
  for (const d of defs) {
    assert.equal(d.inputSchema.additionalProperties, false);
    assert.equal(d.inputSchema.$schema, undefined);
    assert.doesNotMatch(d.name, /send|sign|transfer|pay|swap/);
  }
  assert.throws(() => createRegistry([...READ_ONLY_SOLANA_TOOLS, ...READ_ONLY_SOLANA_TOOLS]), /duplicate/);
  assert.throws(() => createRegistry([{ ...getSolBalancesTool, name: 'Bad Name' }]), /invalid tool name/);
});

test('size limits, timeouts, cancellation and redacted failures', async () => {
  const echo = defineTool({
    name: 'echo',
    description: 'x',
    input: z.strictObject({ n: z.number().int().max(100_000) }),
    run: async ({ n }) => 'x'.repeat(n),
  });
  const slow = defineTool({
    name: 'slow',
    description: 'x',
    input: z.strictObject({}),
    run: (_i, c) => delay(5_000, c.signal),
  });
  const leaky = defineTool({
    name: 'leaky',
    description: 'x',
    input: z.strictObject({}),
    run: async () => {
      throw new Error('fetch failed https://rpc.example/?api-key=SECRET');
    },
  });
  const tools = createRegistry([echo, slow, leaky]);
  const localContext = { signal: AbortSignal.timeout(1_000) };
  assert.match(
    String(
      (
        (await runTool(tools, 'echo', JSON.stringify({ n: 1, pad: 'x'.repeat(5000) }), localContext)) as {
          error: string;
        }
      ).error,
    ),
    /at most 4096 bytes/,
  );
  assert.match(
    String(
      ((await runTool(tools, 'echo', JSON.stringify({ n: 20_000 }), localContext)) as { error: string })
        .error,
    ),
    /larger than 16384/,
  );
  assert.equal((await runTool(tools, 'echo', JSON.stringify({ n: 3 }), localContext)).ok, true);
  assert.match(
    String(
      (
        (await runTool(tools, 'slow', '{}', localContext, {
          maxArgumentBytes: 100,
          maxResultBytes: 100,
          timeoutMs: 20,
        })) as { error: string }
      ).error,
    ),
    /timed out or was cancelled/,
  );
  const cancelled = await runTool(tools, 'slow', '{}', { signal: AbortSignal.abort() });
  assert.match(cancelled.ok ? '' : cancelled.error, /cancelled/);
  const leak = await runTool(tools, 'leaky', '{}', localContext);
  assert.ok(!leak.ok && leak.error.includes('[url]') && !leak.error.includes('SECRET'));
});

test('token balances are truncated for the model, with the total reported', async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({
    pubkey: WALLET,
    account: {
      owner: TOKEN_PROGRAMS['spl-token'],
      data: {
        program: 'spl-token',
        parsed: {
          type: 'account',
          info: {
            owner: WALLET,
            mint: WALLET,
            tokenAmount: { amount: String(i), decimals: 0, uiAmountString: String(i) },
          },
        },
      },
    },
  }));
  const rpc = fakeRpc({
    getTokenAccountsByOwner: (p) => ({
      context: { slot: 1n },
      value: (p[1] as { programId: string }).programId === TOKEN_PROGRAMS['spl-token'] ? many : [],
    }),
  });
  const r = await runTool(registry, 'get_token_balances', JSON.stringify({ owner: WALLET }), { rpc });
  assert.ok(r.ok);
  const result = r.result as { totalAccounts: number; truncated: boolean; accounts: unknown[] };
  assert.deepEqual(
    [result.totalAccounts, result.truncated, result.accounts.length],
    [25, true, MAX_TOKEN_ACCOUNTS_FOR_MODEL],
  );
});

/** A stand-in model that always asks for tools. */
function greedyModel(callsPerResponse: number) {
  const requests: { tool_choice: unknown; messages: number }[] = [];
  const client: ChatClient = {
    chat: {
      completions: {
        async create(body) {
          requests.push({ tool_choice: body.tool_choice, messages: body.messages.length });
          const toolCalls = Array.from({ length: callsPerResponse }, (_, i) => ({
            id: `c${requests.length}-${i}`,
            type: 'function' as const,
            function: { name: 'get_sol_balance', arguments: JSON.stringify({ address: WALLET }) },
          }));
          const last = body.tool_choice === 'none';
          return {
            id: 'x',
            object: 'chat.completion',
            created: 0,
            model: 'm',
            choices: [
              {
                index: 0,
                finish_reason: last ? 'stop' : 'tool_calls',
                logprobs: null,
                message: {
                  role: 'assistant',
                  content: last ? 'final answer' : null,
                  refusal: null,
                  ...(last ? {} : { tool_calls: toolCalls }),
                },
              },
            ],
          } as ChatCompletion;
        },
      },
    },
  };
  return { client, requests };
}

test('model loop: exact request limit, no tools on the final request, total and per-response call limits', async () => {
  const counted: Call[] = [];
  const session: SolanaToolContext = {
    rpc: fakeRpc({ getBalance: () => ({ context: { slot: 1n }, value: 1n }) }, counted),
  };
  const m = greedyModel(6);
  assert.equal(await runToolLoop(m.client, 'm', 'q', registry, session), 'final answer');
  assert.equal(m.requests.length, LIMITS.modelRequests);
  assert.deepEqual(
    m.requests.map((r) => r.tool_choice),
    ['auto', 'auto', 'auto', 'none'],
  );
  // 6 calls proposed per response: 4 run in the first, 4 in the second, then the session limit of 8 stops the rest.
  assert.equal(counted.length, LIMITS.toolCallsTotal);
});

test('model loop: malformed and failing providers surface as errors', async () => {
  const bad = (response: unknown): ChatClient => ({
    chat: { completions: { create: async () => response as ChatCompletion } },
  });
  await assert.rejects(runToolLoop(bad({}), 'm', 'q', registry, ctx), /no message/);
  await assert.rejects(runToolLoop(bad({ choices: [] }), 'm', 'q', registry, ctx), /no message/);
  const ignoresNone: ChatClient = {
    chat: {
      completions: {
        create: async () =>
          greedyModel(1).client.chat.completions.create({ model: 'm', messages: [], tool_choice: 'auto' }),
      },
    },
  };
  await assert.rejects(runToolLoop(ignoresNone, 'm', 'q', registry, ctx), /final allowed request/);
  const down: ChatClient = {
    chat: {
      completions: {
        create: async () => {
          throw new Error('HTTP 500');
        },
      },
    },
  };
  await assert.rejects(runToolLoop(down, 'm', 'q', registry, ctx), /HTTP 500/);
});
