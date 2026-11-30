// A small typed registry for model tool calling. One zod schema per tool is the single
// source of truth for runtime validation, the TypeScript input type and the JSON Schema
// the model sees. The model only proposes calls; runTool validates and runs them.
//
// The limits manage resources. A registry is not a sandbox or a permission system:
// which tools exist, and who may use them, is the application's decision.
import { z } from 'zod';
import { deadlineSignal, safeErrorMessage } from '../solana/rpc.ts';

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const DEFAULT_LIMITS: Readonly<ToolLimits> = Object.freeze({
  maxArgumentBytes: 4096,
  maxResultBytes: 16_384,
  timeoutMs: 15_000,
});

/**
 * A tool over an application context (an RPC client, an API key, nothing at all). `run`
 * receives the context plus `signal`, which aborts at the call's deadline. Cancellation
 * is cooperative: pass `signal` on to every I/O call.
 */
export interface Tool<Context = unknown, Schema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  /** Use z.strictObject so unknown arguments are rejected. */
  input: Schema;
  run(input: z.output<Schema>, context: Context & { signal: AbortSignal }): unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema of the input, without `$schema`, as model providers expect. */
  inputSchema: Readonly<Record<string, unknown>>;
}

/** A frozen set of tools. There is no way to add or replace a tool after creation. */
export interface ToolRegistry<Context = unknown> {
  readonly definitions: readonly ToolDefinition[];
  get(name: string): Tool<Context> | undefined;
}

export interface ToolLimits {
  maxArgumentBytes: number;
  maxResultBytes: number;
  timeoutMs: number;
}

export type ToolResult = { ok: true; result: unknown } | { ok: false; error: string };

/** Identity function that infers the input type from the schema and the context from `run`. */
export function defineTool<Context, Schema extends z.ZodType>(
  tool: Tool<Context, Schema>,
): Tool<Context, Schema> {
  return tool;
}

/** Validates names, rejects duplicates and builds each JSON Schema once. */
export function createRegistry<Context>(tools: readonly Tool<Context>[]): ToolRegistry<Context> {
  const byName = new Map<string, Tool<Context>>();
  const definitions: ToolDefinition[] = [];
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name)) throw new TypeError(`invalid tool name ${JSON.stringify(tool.name)}`);
    if (byName.has(tool.name)) throw new TypeError(`duplicate tool ${tool.name}`);
    byName.set(tool.name, Object.freeze({ ...tool }));
    definitions.push(
      Object.freeze({ name: tool.name, description: tool.description, inputSchema: jsonSchemaOf(tool) }),
    );
  }
  return Object.freeze({
    definitions: Object.freeze(definitions),
    get: (name: string) => byName.get(name),
  });
}

/**
 * Validate and run one model-proposed call. Never throws: unknown tools, bad JSON,
 * invalid arguments, schema failures, oversized inputs or outputs, timeouts and tool
 * errors all come back as `{ ok: false }` with a redacted message.
 *
 * At the deadline runTool returns a timeout error and aborts `signal`. It cannot stop
 * JavaScript that ignores the signal: such a tool keeps running and its result is discarded.
 */
export async function runTool<Context>(
  registry: ToolRegistry<Context>,
  name: unknown,
  rawArguments: unknown,
  context: Context & { signal?: AbortSignal },
  limits: Readonly<ToolLimits> = DEFAULT_LIMITS,
): Promise<ToolResult> {
  const tool = typeof name === 'string' ? registry.get(name) : undefined;
  if (!tool) return failure(`unknown tool ${JSON.stringify(String(name).slice(0, 64))}`);
  if (typeof rawArguments !== 'string' || Buffer.byteLength(rawArguments) > limits.maxArgumentBytes) {
    return failure(`arguments must be a JSON string of at most ${limits.maxArgumentBytes} bytes`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return failure('arguments are not valid JSON');
  }
  let input: ReturnType<typeof tool.input.safeParse>;
  try {
    input = tool.input.safeParse(parsed);
  } catch {
    return failure('invalid arguments: the input schema could not check them');
  }
  if (!input.success) {
    const issues = input.error.issues
      .slice(0, 5)
      .map((issue) => `${issue.path.join('.') || '(arguments)'}: ${issue.message}`);
    return failure(`invalid arguments: ${issues.join('; ')}`);
  }

  const signal = deadlineSignal({
    timeoutMs: limits.timeoutMs,
    ...(context.signal ? { signal: context.signal } : {}),
  });
  if (signal.aborted) return failure('tool call timed out or was cancelled');
  let running: Promise<unknown>;
  try {
    running = Promise.resolve(tool.run(input.data, { ...context, signal }));
  } catch (error) {
    return failure(safeErrorMessage(error));
  }
  // A tool that rejects after the deadline must not become an unhandled rejection.
  running.catch(() => {});

  let output: unknown;
  try {
    const outcome = await Promise.race([running.then((value) => ({ value })), abortion(signal)]);
    if (!('value' in outcome)) return failure('tool call timed out or was cancelled');
    output = outcome.value;
  } catch (error) {
    return failure(signal.aborted ? 'tool call timed out or was cancelled' : safeErrorMessage(error));
  }
  return serialise(output, limits.maxResultBytes);
}

function jsonSchemaOf(tool: Tool<unknown>): Readonly<Record<string, unknown>> {
  let schema: Record<string, unknown>;
  try {
    schema = z.toJSONSchema(tool.input) as Record<string, unknown>;
  } catch {
    throw new TypeError(`tool ${tool.name}: its input schema cannot be expressed as JSON Schema`);
  }
  if (schema.type !== 'object')
    throw new TypeError(`tool ${tool.name}: the input schema must describe an object`);
  delete schema.$schema; // providers expect a bare object schema
  return Object.freeze(schema);
}

function abortion(signal: AbortSignal): Promise<{ aborted: true }> {
  return new Promise((resolve) =>
    signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true }),
  );
}

function serialise(output: unknown, maxBytes: number): ToolResult {
  let json: string | undefined;
  try {
    json = JSON.stringify(output, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
  } catch {
    return failure('the tool result is not JSON-serialisable');
  }
  if (json === undefined) return { ok: true, result: null };
  if (Buffer.byteLength(json) > maxBytes) return failure(`result is larger than ${maxBytes} bytes`);
  return { ok: true, result: JSON.parse(json) };
}

function failure(error: string): ToolResult {
  return { ok: false, error };
}
