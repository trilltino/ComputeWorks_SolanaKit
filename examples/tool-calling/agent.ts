// Model tool calling with the OpenAI Chat Completions API. The model runs off-chain
// and proposes calls; this process validates and executes them (see tools.ts).
// Bounded: at most MAX_ROUNDS model requests and MAX_CALLS tool calls per round.
//
// Any OpenAI-compatible server works through OPENAI_BASE_URL (for example a local
// model server). For Claude or Gemini, replace the create() call with that provider's
// SDK and map its tool-use blocks onto runTool(name, argumentsJson).
import OpenAI from 'openai';
import { runTool, toolDefinitions } from './tools.ts';

const MAX_ROUNDS = 4;
const MAX_CALLS = 4;

async function main() {
  const apiKey = process.env.OPENAI_API_KEY;
  const model = process.env.OPENAI_MODEL;
  const question = process.argv.slice(2).join(' ').trim();
  if (!apiKey || !model) throw new Error('Set OPENAI_API_KEY and OPENAI_MODEL (and OPENAI_BASE_URL for a compatible server)');
  if (!question) throw new Error('Usage: npm run example:tools -- "<question>"');

  const client = new OpenAI({ apiKey, baseURL: process.env.OPENAI_BASE_URL || undefined, timeout: 30_000, maxRetries: 1 });
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: 'You answer questions about Solana using the tools. Never invent balances or prices; if a tool fails, say so.' },
    { role: 'user', content: question },
  ];
  const tools = toolDefinitions();

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const response = await client.chat.completions.create({ model, messages, tools, tool_choice: 'auto' });
    const reply = response.choices[0]?.message;
    if (!reply) throw new Error('Model returned no message');
    const calls = reply.tool_calls ?? [];
    if (calls.length === 0) {
      console.log(reply.content ?? '(empty answer)');
      return;
    }
    messages.push(reply);
    for (const [i, call] of calls.entries()) {
      const result = call.type !== 'function' ? { ok: false as const, error: 'only function tools are supported' }
        : i >= MAX_CALLS ? { ok: false as const, error: `too many tool calls in one turn (limit ${MAX_CALLS})` }
        : await runTool(call.function.name, call.function.arguments);
      const label = call.type === 'function' ? call.function.name : call.type;
      console.error(`tool ${label}: ${result.ok ? 'ok' : `error: ${result.error}`}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
  throw new Error(`No final answer after ${MAX_ROUNDS} model requests`);
}

main().catch((error: unknown) => {
  // Do not print raw provider responses, which can contain sensitive data.
  const detail = error instanceof OpenAI.APIError ? `model API returned HTTP ${error.status ?? 'error'}`
    : error instanceof Error ? error.message : 'unknown error';
  console.error('Tool-calling example failed:', detail);
  process.exitCode = 1;
});
