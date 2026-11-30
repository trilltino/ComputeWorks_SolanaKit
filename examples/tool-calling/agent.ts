// npm run example:tools -- "<question>"
// Model tool calling with the OpenAI Chat Completions API, or any OpenAI-compatible
// server (for example a local model) through OPENAI_BASE_URL. The model runs off-chain
// and proposes calls; this process validates and runs them through the registry in tools.ts.
//
// Another provider: replace the create() call. Claude's Messages API returns tool_use
// blocks (name, input) and takes tool_result blocks back; Gemini returns functionCall
// parts. Pass each name and JSON.stringify(input) to runTool. toolDefinitions() gives
// provider-neutral JSON Schemas.
import { pathToFileURL } from 'node:url';
import OpenAI from 'openai';
import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import { checkHttpUrl, createRpc, safeErrorMessage } from '../../src/solana/index.ts';
import {
  createRegistry,
  runTool,
  toolDefinitions,
  READ_ONLY_TOOLS,
  type ToolContext,
  type ToolRegistry,
  type ToolResult,
} from './tools.ts';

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

export async function runToolLoop(
  client: ChatClient,
  model: string,
  question: string,
  registry: ToolRegistry,
  ctx: ToolContext,
  log: (line: string) => void = () => {},
): Promise<string> {
  const tools = toolDefinitions(registry).map((d) => ({
    type: 'function' as const,
    function: { name: d.name, description: d.description, parameters: d.inputSchema },
  }));
  const messages: ChatCompletionMessageParam[] = [
    {
      role: 'system',
      content:
        'You answer questions about Solana using the tools. Never invent balances or prices; if a tool fails, say so.',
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
      { ...(ctx.signal ? { signal: ctx.signal } : {}), timeout: LIMITS.requestTimeoutMs, maxRetries: 0 },
    );
    const reply = Array.isArray(response?.choices) ? response.choices[0]?.message : undefined;
    if (!reply || typeof reply !== 'object') throw new Error('model returned no message');
    const calls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
    if (calls.length === 0) return typeof reply.content === 'string' ? reply.content : '';
    // tool_choice 'none' forbids this; a server that ignores it gets no tool results.
    if (last) throw new Error('model requested tools on the final allowed request');
    messages.push(reply);
    for (const [i, call] of calls.entries()) {
      const label = call.type === 'function' ? call.function.name.slice(0, 64) : call.type;
      const refused = refusal(call.type, i, executed);
      let result: ToolResult;
      if (refused !== null || call.type !== 'function') {
        result = { ok: false, error: refused ?? 'only function tools are supported' };
      } else {
        executed++;
        result = await runTool(registry, call.function.name, call.function.arguments, ctx);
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
  const apiKey = process.env.OPENAI_API_KEY;
  const model = process.env.OPENAI_MODEL;
  const question = process.argv.slice(2).join(' ').trim();
  if (!apiKey || !model) {
    throw new Error('Set OPENAI_API_KEY and OPENAI_MODEL (and OPENAI_BASE_URL for a compatible server)');
  }
  if (!question || question.length > LIMITS.maxQuestionLength) {
    throw new Error(
      `Usage: npm run example:tools -- "<question of at most ${LIMITS.maxQuestionLength} characters>"`,
    );
  }
  const baseURL = process.env.OPENAI_BASE_URL || undefined;
  if (baseURL) checkHttpUrl(baseURL, 'OPENAI_BASE_URL');
  const client = new OpenAI({ apiKey, baseURL, maxRetries: 0, timeout: LIMITS.requestTimeoutMs });
  const ctx: ToolContext = {
    rpc: createRpc(process.env.SOLANA_RPC_URL),
    signal: AbortSignal.timeout(LIMITS.sessionDeadlineMs),
    ...(process.env.JUPITER_API_KEY ? { jupiterApiKey: process.env.JUPITER_API_KEY } : {}),
  };
  console.log(
    await runToolLoop(client, model, question, createRegistry(READ_ONLY_TOOLS), ctx, (line) =>
      console.error(line),
    ),
  );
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
    console.error('Tool-calling example failed:', detail);
    process.exitCode = 1;
  });
}
