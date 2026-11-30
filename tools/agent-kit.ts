// Adapter that registers one Solana Agent Kit action (sendaifun/solana-agent-kit 2.0.10,
// Apache-2.0) as a tool in this kit's registry. This kit does not depend on Agent Kit: its core
// alone adds 224 packages (LangChain, OpenAI Agents, the AI SDK, @solana/web3.js 1, zod 3), and
// plugins add far more. Install it yourself to use this adapter; types here are structural.
//
// An Agent Kit action is { name, description, schema (zod 3), handler(agent, input) }. Nothing in
// that definition says what the handler does: read-only and consequential actions look alike,
// and both reach agent.wallet to sign and send. Examples from @solana-agent-kit/plugin-token 2.0.9:
//   reads state            GET_TPS, BALANCE_ACTION (RPC); FETCH_PRICE, RUGCHECK (external APIs)
//   signs and submits      TRANSFER, TRADE, STAKE_WITH_JUPITER, CREATE_LIMIT_ORDER, SWAP
//   other side effects     REQUEST_FUNDS (faucet), LAUNCH_PUMPFUN_TOKEN (uploads, then submits)
// So this adapter exposes an action only on an agent whose wallet came from
// createReadOnlyAgentKitWallet, which refuses every signing and sending call, and only when you
// declare it read-only. It does not decide that an action is safe; it limits what a mistake costs.
//
// Agent Kit handlers take no AbortSignal: at a deadline runTool returns an error and discards
// the late result, but the handler keeps running. Handlers report failures as
// { status: "error", message } rather than throwing; that becomes a tool error.
import type { z } from 'zod';
import { isRecord } from '../solana/rpc.ts';
import type { Tool } from './registry.ts';

const READ_ONLY_WALLETS = new WeakSet<object>();
const MAX_DESCRIPTION_LENGTH = 1024;

/** Agent Kit's BaseWallet, with every signing and sending method refusing. */
export interface ReadOnlyAgentKitWallet<PublicKey> {
  readonly publicKey: PublicKey;
  signTransaction(transaction: unknown): Promise<never>;
  signAllTransactions(transactions: unknown[]): Promise<never>;
  sendTransaction(transaction: unknown): Promise<never>;
  signAndSendTransaction(transaction: unknown): Promise<never>;
  signMessage(message: Uint8Array): Promise<never>;
}

export interface AgentKitToolOptions<Schema extends z.ZodType> {
  /** A SolanaAgentKit built with createReadOnlyAgentKitWallet and no EVM wallet. */
  agent: unknown;
  /** One action, for example agent.actions.find((a) => a.name === 'GET_TPS'). */
  action: unknown;
  /** Registry name: lower-case letters, digits and underscores. */
  name: string;
  /** What the model may send: a strict zod object, usually narrower than the action's own schema. */
  input: Schema;
  /** Your statement that the action only reads. Nothing else is accepted. */
  effect: 'read';
  /** Default: the action's own description. */
  description?: string;
}

/** A wallet for Agent Kit that holds no key: `publicKey` (a web3.js PublicKey) is only read. */
export function createReadOnlyAgentKitWallet<PublicKey>(
  publicKey: PublicKey,
): ReadOnlyAgentKitWallet<PublicKey> {
  const refuse = () =>
    Promise.reject(new Error('read-only Agent Kit wallet: signing and sending are disabled'));
  const wallet = Object.freeze({
    publicKey,
    signTransaction: refuse,
    signAllTransactions: refuse,
    sendTransaction: refuse,
    signAndSendTransaction: refuse,
    signMessage: refuse,
  });
  READ_ONLY_WALLETS.add(wallet);
  return wallet;
}

/** Wrap one read-only Agent Kit action as a registry tool. Throws if any precondition fails. */
export function agentKitTool<Schema extends z.ZodType>(
  options: AgentKitToolOptions<Schema>,
): Tool<object, Schema> {
  if (options.effect !== 'read') {
    throw new TypeError(
      'only read-only Agent Kit actions can be registered; wire others behind your own authorisation',
    );
  }
  const action = parseAction(options.action);
  const agent = options.agent;
  if (!isRecord(agent) || !isRecord(agent.wallet) || !READ_ONLY_WALLETS.has(agent.wallet)) {
    throw new TypeError('the agent must be built with createReadOnlyAgentKitWallet()');
  }
  if (agent.evmWallet !== undefined) throw new TypeError('the agent must not hold an EVM wallet');
  const description = (options.description ?? action.description).replace(/\s+/g, ' ').trim();
  if (!description || description.length > MAX_DESCRIPTION_LENGTH) {
    throw new TypeError(`description must be 1 to ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  return {
    name: options.name,
    description,
    input: options.input,
    run: async (input, context) => {
      // The action's own schema must accept what yours let through, with its own defaults.
      const checked = action.schema.safeParse(input);
      if (!checked.success || !isRecord(checked.data)) {
        throw new Error(`the arguments do not satisfy ${action.name}'s own schema`);
      }
      context.signal.throwIfAborted();
      const output: unknown = await action.handler(agent, checked.data);
      if (!isRecord(output)) throw new Error(`${action.name} returned a non-object result`);
      if (output.status === 'error') {
        throw new Error(
          typeof output.message === 'string' ? output.message : `${action.name} reported an error`,
        );
      }
      return output;
    },
  };
}

interface AgentKitAction {
  name: string;
  description: string;
  schema: { safeParse(input: unknown): { success: boolean; data?: unknown } };
  handler(agent: unknown, input: Record<string, unknown>): Promise<unknown>;
}

function parseAction(value: unknown): AgentKitAction {
  const invalid = new TypeError(
    'not an Agent Kit action: expected name, description, schema.safeParse and handler',
  );
  if (!isRecord(value)) throw invalid;
  const { name, description, schema, handler } = value;
  if (typeof name !== 'string' || !name || name.length > 100 || typeof description !== 'string')
    throw invalid;
  if (!isRecord(schema) || typeof handler !== 'function') throw invalid;
  const safeParse = schema.safeParse;
  if (typeof safeParse !== 'function') throw invalid;
  return {
    name,
    description,
    schema: {
      safeParse: (input) => {
        const result: unknown = Reflect.apply(safeParse, schema, [input]);
        return isRecord(result)
          ? { success: result.success === true, data: result.data }
          : { success: false };
      },
    },
    handler: async (agent, input) => Reflect.apply(handler, value, [agent, input]),
  };
}
