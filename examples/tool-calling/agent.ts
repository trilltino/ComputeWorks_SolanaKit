import OpenAI from 'openai';
import { getBalance } from './tools.ts';

async function main() {
  const apiKey = process.env.OPENAI_API_KEY;
  const model = process.env.OPENAI_MODEL;
  const question = process.argv.slice(2).join(' ').trim();
  if (!apiKey || !model) throw new Error('Set OPENAI_API_KEY and OPENAI_MODEL');
  if (!question) throw new Error('Provide a question about a Solana devnet address');

  const client = new OpenAI({ apiKey, timeout: 30_000, maxRetries: 0 });
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: 'Answer questions about Solana devnet balances. Use the tool for a balance lookup. Never invent a balance.' },
    { role: 'user', content: question },
  ];
  const first = await client.chat.completions.create({
    model, messages,
    tools: [{ type: 'function', function: {
      name: 'get_balance', description: 'Read the balance of a Solana devnet address in lamports',
      strict: true,
      parameters: { type: 'object', properties: { address: { type: 'string' } }, required: ['address'], additionalProperties: false },
    } }],
    tool_choice: 'auto', parallel_tool_calls: false,
  });
  const reply = first.choices[0]?.message;
  if (!reply) throw new Error('Model returned no message');
  const calls = reply.tool_calls ?? [];
  if (calls.length === 0) {
    console.log('No tool call executed. Model response:', reply.content ?? '(empty)');
    return;
  }
  const call = calls[0];
  if (calls.length !== 1 || !call || call.type !== 'function' || call.function.name !== 'get_balance') {
    throw new Error('Unexpected tool request');
  }
  const input: unknown = JSON.parse(call.function.arguments);
  const result = await getBalance(input);
  console.log('RPC result:', JSON.stringify(result));
  messages.push(reply, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
  const second = await client.chat.completions.create({ model, messages });
  const answer = second.choices[0]?.message.content;
  if (!answer) throw new Error('Model returned no final answer');
  console.log(answer);
}

main().catch((error: unknown) => {
  // Do not print raw provider responses, which can contain sensitive data.
  console.error('Tool-calling example failed. Check model configuration, input and RPC connectivity.', error instanceof Error ? `(${error.name})` : '');
  process.exitCode = 1;
});
