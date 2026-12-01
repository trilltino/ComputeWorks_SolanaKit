// npm run starter                    offline: one typed tool and a fixed call, no model
// npm run starter -- "<question>"    bounded model loop over validated, read-only tools
import { pathToFileURL } from 'node:url';
import OpenAI from 'openai';
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import { z } from 'zod';
import { createRpc, formatUnits, parseAmount, parseHttpUrl, safeErrorMessage } from '../../solana/index.ts';
import {
  createRegistry,
  defineTool,
  runTool,
  type ToolRegistry,
  type ToolResult,
} from '../../tools/index.ts';
import { READ_ONLY_SOLANA_TOOLS, type SolanaToolContext } from '../../tools/solana.ts';

export const LIMITS = Object.freeze({
  /** HTTP requests to the model, exactly: SDK retries are disabled. The last one may not call tools. */
  modelRequests: 4,
  toolCallsPerRequest: 4,
  toolCallsTotal: 8,
  requestTimeoutMs: 30_000,
  sessionDeadlineMs: 120_000,
  maxCompletionTokens: 1024,
  maxConversationBytes: 200_000,
  maxQuestionLength: 2000,
});

/** An example of your own tool: replace run() with business logic. */
export const formatLamportsTool = defineTool({
  name: 'format_lamports',
  description: 'Format an exact integer number of lamports as SOL.',
  input: z.strictObject({
    lamports: z
      .string()
      .max(20)
      .regex(/^(0|[1-9][0-9]*)$/)
      .describe('Unsigned integer lamports'),
  }),
  run: ({ lamports }) => {
    const amount = parseAmount(lamports, 'lamports');
    return { lamports: amount.toString(), sol: formatUnits(amount, 9) };
  },
});

export const OFFLINE_PROPOSED_CALL = Object.freeze({
  name: 'format_lamports',
  arguments: '{"lamports":"1500000000"}',
});

/** The one method this loop needs, so tests and other SDKs can stand in for OpenAI. */
export interface ChatClient {
  chat: {
    completions: {
      create(
        body: ChatCompletionCreateParamsNonStreaming,
        options?: { signal?: AbortSignal; timeout?: number; maxRetries?: number },
      ): PromiseLike<ChatCompletion>;
    };
  };
}

export async function runToolLoop<Context>(
  client: ChatClient,
  model: string,
  question: string,
  registry: ToolRegistry<Context>,
  context: Context & { signal?: AbortSignal },
  log: (line: string) => void = () => {},
): Promise<string> {
  const tools = registry.definitions.map((definition) => ({
    type: 'function' as const,
    function: {
      name: definition.name,
      description: definition.description,
      parameters: { ...definition.inputSchema },
    },
  }));
  const messages: ChatCompletionMessageParam[] = [
    {
      role: 'system',
      content:
        'You answer questions about Solana using the tools. Never invent balances; if a tool fails, say so.',
    },
    { role: 'user', content: question },
  ];
  let executed = 0;
  for (let request = 1; request <= LIMITS.modelRequests; request++) {
    const last = request === LIMITS.modelRequests;
    const response = await client.chat.completions.create(
      {
        model,
        messages,
        tools,
        tool_choice: last ? 'none' : 'auto',
        max_completion_tokens: LIMITS.maxCompletionTokens,
      },
      {
        ...(context.signal ? { signal: context.signal } : {}),
        timeout: LIMITS.requestTimeoutMs,
        maxRetries: 0,
      },
    );
    const reply = Array.isArray(response?.choices) ? response.choices[0]?.message : undefined;
    if (!reply || typeof reply !== 'object') throw new Error('model returned no message');
    const calls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
    if (calls.length === 0) return typeof reply.content === 'string' ? reply.content : '';
    // tool_choice 'none' forbids this; a server that ignores it gets no tool results.
    if (last) throw new Error('model requested tools on the final allowed request');

    messages.push(reply);
    for (const [index, call] of calls.entries()) {
      const label = call.type === 'function' ? call.function.name.slice(0, 64) : call.type;
      const refused = refusal(call.type, index, executed);
      let result: ToolResult;
      if (refused !== null || call.type !== 'function') {
        result = { ok: false, error: refused ?? 'only function tools are supported' };
      } else {
        executed++;
        result = await runTool(registry, call.function.name, call.function.arguments, context);
      }
      log(`tool ${label}: ${result.ok ? 'ok' : `error: ${result.error}`}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
    if (Buffer.byteLength(JSON.stringify(messages)) > LIMITS.maxConversationBytes) {
      throw new Error('conversation size limit reached');
    }
  }
  throw new Error(`no final answer after ${LIMITS.modelRequests} model requests`);
}

/** Why a proposed call is not run, or null if it may run. */
function refusal(type: string, indexInResponse: number, executedSoFar: number): string | null {
  if (type !== 'function') return 'only function tools are supported';
  if (indexInResponse >= LIMITS.toolCallsPerRequest) {
    return `not run: more than ${LIMITS.toolCallsPerRequest} tool calls in one response`;
  }
  if (executedSoFar >= LIMITS.toolCallsTotal) {
    return `not run: session limit of ${LIMITS.toolCallsTotal} tool calls reached`;
  }
  return null;
}

async function main() {
  const question = process.argv.slice(2).join(' ').trim();
  if (question) await askModel(question);
  else await runOfflineCall();
}

async function runOfflineCall() {
  const registry = createRegistry([formatLamportsTool]);
  console.log('Deterministic offline fixture (not model inference):');
  console.log(JSON.stringify(OFFLINE_PROPOSED_CALL, null, 2));
  console.log('Tool definition exposed to a model:');
  console.log(JSON.stringify(registry.definitions[0], null, 2));
  const result = await runTool(registry, OFFLINE_PROPOSED_CALL.name, OFFLINE_PROPOSED_CALL.arguments, {});
  console.log('Validated result:');
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

async function askModel(question: string) {
  const apiKey = process.env.OPENAI_API_KEY;
  const model = process.env.OPENAI_MODEL;
  if (!apiKey || !model) {
    throw new Error('Set OPENAI_API_KEY and OPENAI_MODEL (and OPENAI_BASE_URL for a compatible server)');
  }
  if (question.length > LIMITS.maxQuestionLength) {
    throw new Error(`The question must be at most ${LIMITS.maxQuestionLength} characters`);
  }
  const baseURL = process.env.OPENAI_BASE_URL || undefined;
  if (baseURL) parseHttpUrl(baseURL, 'OPENAI_BASE_URL');
  const client = new OpenAI({ apiKey, baseURL, maxRetries: 0, timeout: LIMITS.requestTimeoutMs });

  // Your mandate starts here: the registry is the complete list of what the model may call.
  const registry = createRegistry<SolanaToolContext>([...READ_ONLY_SOLANA_TOOLS, formatLamportsTool]);
  const context: SolanaToolContext & { signal: AbortSignal } = {
    rpc: createRpc(process.env.SOLANA_RPC_URL),
    signal: AbortSignal.timeout(LIMITS.sessionDeadlineMs),
  };
  const answer = await runToolLoop(client, model, question, registry, context, (line) => console.error(line));
  console.log(answer);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Never print raw provider responses or URLs: they can contain keys or private data.
    const detail =
      error instanceof OpenAI.APIError
        ? error.status
          ? `model API returned HTTP ${error.status}`
          : 'model API request failed (connection or timeout)'
        : safeErrorMessage(error);
    console.error('Starter failed:', detail);
    process.exitCode = 1;
  });
}
