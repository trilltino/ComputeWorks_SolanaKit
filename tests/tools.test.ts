// Offline: what happens to model-proposed tool calls. No model and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTool, toolDefinitions, TOOLS } from '../examples/tool-calling/tools.ts';
import { fakeRpc } from './helpers.ts';

const WALLET = 'CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5';
const rpc = fakeRpc({ getBalance: () => ({ context: { slot: 3n }, value: 1500000000n }) });

test('a valid call runs the real function and returns its result', async () => {
  const r = await runTool('get_sol_balance', JSON.stringify({ address: WALLET }), { rpc });
  assert.deepEqual(r, { ok: true, result: { address: WALLET, lamports: '1500000000', sol: '1.5', slot: '3' } });
});

test('malformed tool requests come back as errors, never exceptions', async () => {
  const inherited = Object.create({ address: WALLET }) as Record<string, unknown>;
  inherited.other = 'x';
  const cases: [string, string, RegExp][] = [
    ['transfer_sol', '{}', /unknown tool/],
    ['__proto__', '{}', /unknown tool/],
    ['get_sol_balance', '{address:', /not valid JSON/],
    ['get_sol_balance', '[]', /expected exactly/],
    ['get_sol_balance', '{}', /expected exactly/],
    ['get_sol_balance', JSON.stringify({ address: 42 }), /expected exactly/],
    ['get_sol_balance', JSON.stringify({ address: WALLET, rpcUrl: 'https://evil.test' }), /expected exactly/],
    ['get_sol_balance', JSON.stringify(inherited), /expected exactly/],
    ['get_sol_balance', JSON.stringify({ address: '1'.repeat(31) }), /not a valid Solana address/],
    ['get_oracle_price', JSON.stringify({ feed: 'DOGE' }), /feed id/],
  ];
  for (const [name, args, pattern] of cases) {
    const r = await runTool(name, args, { rpc });
    assert.equal(r.ok, false, `${name} ${args}`);
    assert.match(r.ok ? '' : r.error, pattern, `${name} ${args}`);
  }
});

test('RPC failures are reported to the model as tool errors', async () => {
  const down = fakeRpc({ getBalance: () => { throw new Error('rpc down'); } });
  const r = await runTool('get_sol_balance', JSON.stringify({ address: WALLET }), { rpc: down });
  assert.equal(r.ok, false);
});

test('tool schemas are strict and read-only', () => {
  const defs = toolDefinitions();
  assert.deepEqual(defs.map((d) => d.function.name).sort(), Object.keys(TOOLS).sort());
  for (const d of defs) {
    assert.equal(d.function.strict, true);
    assert.equal(d.function.parameters.additionalProperties, false);
    assert.deepEqual(d.function.parameters.required, Object.keys(d.function.parameters.properties));
    assert.doesNotMatch(d.function.name, /send|sign|transfer|pay|swap/);
  }
});
