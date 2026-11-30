// Fetch an agent's registration file from the URI in its registry record. Everything here is
// untrusted: whoever registered the agent chose the URI, an https:// file can change at any time,
// and its text is data, never instructions for a model. Do not give a model a tool that fetches
// arbitrary URIs. Fields follow the registration file that QuantuLabs/8004-solana-ts (MIT) at
// 67a896a6a871ca333c59b99fd73882d07d659959 builds (src/utils/registration-file-builder.ts); only
// a bounded subset is returned and anything else is dropped.
//
// URL checks are hygiene, not SSRF protection: https only (ipfs:// through a gateway you
// configure), no credentials, no IP-literal or localhost hosts, no redirects, a deadline and a
// size limit. DNS can still point a name anywhere.
import { isIP } from 'node:net';
import { deadlineSignal, isRecord, readLimitedText, type CallOptions } from '../solana/rpc.ts';

export const REGISTRATION_TYPE = 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1';
const DEFAULT_MAX_BYTES = 65_536;
const MAX_BYTES = 1_048_576;
const CID = /^[A-Za-z0-9]{46,100}$/;
const MAX_ENTRIES = 32;

export interface AgentMetadataOptions extends CallOptions {
  /** https base of an IPFS gateway you trust to serve /ipfs/<cid>. Required for ipfs:// URIs. */
  ipfsGateway?: string;
  /** Default 65536. */
  maxBytes?: number;
  fetch?: typeof fetch;
}

export interface AgentMetadata {
  /** The URL actually fetched. */
  url: string;
  type: string | null;
  name: string | null;
  description: string | null;
  image: string | null;
  services: { name: string; endpoint: string }[];
  registrations: { agentId: string; agentRegistry: string }[];
  /** Fields that were present but missing, mistyped or over-long, and were dropped. */
  problems: string[];
}

/** The https URL to fetch for an agent URI, or a thrown reason it will not be fetched. */
export function resolveMetadataUrl(uri: string, ipfsGateway?: string): URL {
  if (uri.startsWith('ipfs://')) {
    if (ipfsGateway === undefined) throw new TypeError('ipfs:// metadata needs a configured ipfsGateway');
    const [cid = '', ...path] = uri.slice('ipfs://'.length).split('/');
    if (!CID.test(cid)) throw new TypeError('ipfs:// URI has no valid CID');
    const gateway = safeHttpsUrl(ipfsGateway, 'ipfsGateway');
    const suffix = path.length > 0 ? `/${path.map(encodeURIComponent).join('/')}` : '';
    return safeHttpsUrl(new URL(`ipfs/${cid}${suffix}`, withSlash(gateway)).href, 'metadata URI');
  }
  return safeHttpsUrl(uri, 'metadata URI');
}

/** GET the registration file and return its validated subset. Throws if it is not a JSON object. */
export async function fetchAgentMetadata(
  uri: string,
  options: AgentMetadataOptions = {},
): Promise<AgentMetadata> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_BYTES) {
    throw new RangeError(`maxBytes must be an integer from 1 to ${MAX_BYTES}`);
  }
  const url = resolveMetadataUrl(uri, options.ipfsGateway);
  const response = await (options.fetch ?? fetch)(url, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    credentials: 'omit',
    signal: deadlineSignal(options),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`metadata host answered HTTP ${response.status}`);
  }
  let body: unknown;
  try {
    body = JSON.parse(await readLimitedText(response, maxBytes));
  } catch (error) {
    throw new Error(`metadata is unreadable: ${error instanceof Error ? error.message : 'invalid'}`);
  }
  if (!isRecord(body)) throw new TypeError('metadata is not a JSON object');
  const problems: string[] = [];
  const text = (field: string, max: number): string | null => {
    const value = body[field];
    if (value === undefined) return null;
    if (typeof value === 'string' && value.length <= max) return value;
    problems.push(`${field} is not a string of at most ${max} characters`);
    return null;
  };
  return {
    url: url.href,
    type: text('type', 200),
    name: text('name', 256),
    description: text('description', 4096),
    image: text('image', 2048),
    services: entries(body.services, 'services', problems, ({ name, endpoint }) =>
      bounded(name, 64) && bounded(endpoint, 2048) ? { name, endpoint } : null,
    ),
    registrations: entries(body.registrations, 'registrations', problems, ({ agentId, agentRegistry }) => {
      const id = typeof agentId === 'number' && Number.isSafeInteger(agentId) ? String(agentId) : agentId;
      return bounded(id, 128) && bounded(agentRegistry, 256) ? { agentId: id, agentRegistry } : null;
    }),
    problems,
  };
}

function entries<T>(
  value: unknown,
  field: string,
  problems: string[],
  read: (entry: Record<string, unknown>) => T | null,
): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push(`${field} is not an array`);
    return [];
  }
  if (value.length > MAX_ENTRIES)
    problems.push(`${field} has more than ${MAX_ENTRIES} entries; the rest were dropped`);
  const kept: T[] = [];
  for (const entry of value.slice(0, MAX_ENTRIES)) {
    const parsed = isRecord(entry) ? read(entry) : null;
    if (parsed === null) problems.push(`a ${field} entry is malformed`);
    else kept.push(parsed);
  }
  return kept;
}

function safeHttpsUrl(input: string, label: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new TypeError(`${label} is not a valid URL`);
  }
  if (url.protocol !== 'https:') throw new TypeError(`${label} must use https`);
  if (url.username || url.password) throw new TypeError(`${label} must not contain credentials`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 || host === 'localhost' || host.endsWith('.localhost')) {
    throw new TypeError(`${label} must name a public host, not an IP address or localhost`);
  }
  return url;
}

const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

const withSlash = (url: URL): string => (url.href.endsWith('/') ? url.href : `${url.href}/`);
