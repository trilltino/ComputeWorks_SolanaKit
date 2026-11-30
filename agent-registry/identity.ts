// Read-only inspection of agent identities in "8004 for Solana", the ERC-8004 agent registry that
// the Solana Foundation's Agent Registry page links to. The registry and its SDK are maintained by
// QuantuLabs, a third party; the Foundation page is a directory. Program ids, the PDA seed and the
// AgentAccount layout follow QuantuLabs/8004-solana-ts (MIT) at
// 67a896a6a871ca333c59b99fd73882d07d659959: src/core/programs.ts, src/core/pda-helpers.ts
// (getAgentPDA), src/core/borsh-schemas.ts (AgentAccount) and
// src/core/instruction-discriminators.ts. That SDK uses @solana/web3.js 1, so this is a small Kit
// decoder of the one account read here. An agent is a Metaplex Core asset; the AssetV1 prefix
// (key byte 1, then the owner) is mpl-core's account layout.
//
// Two separate results:
//   checks  the record exists at the canonical PDA, is owned by the registry program, decodes,
//           names this asset, and its cached owner matches the Core asset's actual owner
//   agent   what the registry records: owner, operational wallet, metadata URI and counters
// A registration does not show hardware-backed execution, tool authorisation, safe behaviour,
// confinement, correct delivery or policy compliance, and an attested signer does not own an
// identity unless you bind the two yourself. The metadata URI and its content are untrusted.
import {
  address,
  addDecoderSizePrefix,
  fixDecoderSize,
  getAddressDecoder,
  getAddressEncoder,
  getBytesDecoder,
  getOptionDecoder,
  getProgramDerivedAddress,
  getStructDecoder,
  getU32Decoder,
  getU64Decoder,
  getU8Decoder,
  getUtf8Decoder,
  unwrapOption,
  type Address,
} from '@solana/kit';
import {
  decodeAccountData,
  deadlineSignal,
  getClusterIdentity,
  parseAddress,
  toHex,
  SOLANA_NETWORKS,
  type AccountSnapshot,
  type ReadOptions,
  type SolanaRpc,
} from '../solana/rpc.ts';

/** Registry program per cluster (programs.ts). Other clusters need an explicit program id. */
export const AGENT_REGISTRY_PROGRAMS = Object.freeze({
  devnet: address('8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C'),
  mainnet: address('8oo4dC4JvBLwy5tGgiH3WwK4B9PWxL9Z4XjA2jzkQMbQ'),
});
export const MPL_CORE_PROGRAM = address('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
const AGENT_SEED = 'agent';
const AGENT_ACCOUNT_DISCRIMINATOR = Uint8Array.from([241, 119, 69, 140, 233, 9, 112, 50]);
const CORE_ASSET_V1 = 1;
/** Upstream LIMITS and borsh-schemas.ts bounds. */
const MAX_URI_BYTES = 250;
const MAX_NAME_BYTES = 32;
const MAX_COLLECTION_POINTER_BYTES = 128;

const ADDRESS = getAddressDecoder();
const DIGEST = fixDecoderSize(getBytesDecoder(), 32);
const STRING = addDecoderSizePrefix(getUtf8Decoder(), getU32Decoder());
const AGENT_ACCOUNT = getStructDecoder([
  ['collection', ADDRESS],
  ['creator', ADDRESS],
  ['owner', ADDRESS],
  ['asset', ADDRESS],
  ['bump', getU8Decoder()],
  ['atomEnabled', getU8Decoder()],
  ['agentWallet', getOptionDecoder(ADDRESS)],
  ['feedbackDigest', DIGEST],
  ['feedbackCount', getU64Decoder()],
  ['responseDigest', DIGEST],
  ['responseCount', getU64Decoder()],
  ['revokeDigest', DIGEST],
  ['revokeCount', getU64Decoder()],
  ['parentAsset', getOptionDecoder(ADDRESS)],
  ['parentLocked', getU8Decoder()],
  ['collectionLocked', getU8Decoder()],
  ['agentUri', STRING],
  ['name', STRING],
  ['collectionPointer', STRING],
]);

export interface AgentRecord {
  /** The agent's identifier: its Metaplex Core asset. */
  asset: Address;
  collection: Address;
  creator: Address;
  /** Cached from the Core asset at the last registry update. */
  owner: Address;
  /** Operational wallet the owner set, or null if none. */
  agentWallet: Address | null;
  parentAsset: Address | null;
  /** Metadata reference. Untrusted: see metadata.ts. */
  agentUri: string;
  name: string;
  collectionPointer: string;
  bump: number;
  atomEnabled: boolean;
  parentLocked: boolean;
  collectionLocked: boolean;
  /** Hash chains and counts of feedback, responses and revocations (reputation events). */
  feedback: { count: bigint; digest: string };
  responses: { count: bigint; digest: string };
  revocations: { count: bigint; digest: string };
}

export interface RegistryCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface AgentInspection {
  asset: Address;
  programId: Address;
  /** Where the program id came from: your configuration, or the cluster's genesis hash. */
  programSource: 'configured' | 'devnet' | 'mainnet';
  recordAddress: Address;
  contextSlot: bigint;
  agent: AgentRecord | null;
  coreAssetOwner: Address | null;
  /** The identity is consistent only if every check passes. */
  checks: RegistryCheck[];
}

/** Decode an AgentAccount. Throws on a wrong discriminator, truncation or out-of-bound fields. */
export function decodeAgentAccount(data: Uint8Array): AgentRecord {
  if (data.length < AGENT_ACCOUNT_DISCRIMINATOR.length) throw new Error('not an AgentAccount: too short');
  if (!AGENT_ACCOUNT_DISCRIMINATOR.every((byte, i) => data[i] === byte)) {
    throw new Error('not an AgentAccount discriminator');
  }
  const [raw] = AGENT_ACCOUNT.read(data, AGENT_ACCOUNT_DISCRIMINATOR.length);
  const bytes = (text: string) => Buffer.byteLength(text);
  if (bytes(raw.agentUri) > MAX_URI_BYTES || bytes(raw.name) > MAX_NAME_BYTES) {
    throw new Error('AgentAccount URI or name is longer than the registry allows');
  }
  if (bytes(raw.collectionPointer) > MAX_COLLECTION_POINTER_BYTES) {
    throw new Error('AgentAccount collection pointer is too long');
  }
  return {
    asset: raw.asset,
    collection: raw.collection,
    creator: raw.creator,
    owner: raw.owner,
    agentWallet: unwrapOption(raw.agentWallet),
    parentAsset: unwrapOption(raw.parentAsset),
    agentUri: raw.agentUri,
    name: raw.name,
    collectionPointer: raw.collectionPointer,
    bump: raw.bump,
    atomEnabled: flag(raw.atomEnabled, 'atom_enabled'),
    parentLocked: flag(raw.parentLocked, 'parent_locked'),
    collectionLocked: flag(raw.collectionLocked, 'col_locked'),
    feedback: { count: raw.feedbackCount, digest: toHex(Uint8Array.from(raw.feedbackDigest)) },
    responses: { count: raw.responseCount, digest: toHex(Uint8Array.from(raw.responseDigest)) },
    revocations: { count: raw.revokeCount, digest: toHex(Uint8Array.from(raw.revokeDigest)) },
  };
}

export async function agentRecordAddress(asset: Address, programId: Address) {
  return getProgramDerivedAddress({
    programAddress: programId,
    seeds: [AGENT_SEED, getAddressEncoder().encode(asset)],
  });
}

/**
 * Read an agent's registry record and its Core asset in one getMultipleAccounts call. Without
 * `programId`, the registry is chosen from the cluster's genesis hash: devnet or mainnet only,
 * never a simulator.
 */
export async function inspectAgent(
  rpc: SolanaRpc,
  assetInput: unknown,
  options: ReadOptions & { programId?: string } = {},
): Promise<AgentInspection> {
  const asset = parseAddress(assetInput, 'agent asset');
  const { programId, programSource } = await registryProgram(rpc, options);
  const [recordAddress] = await agentRecordAddress(asset, programId);
  const { context, value } = await rpc
    .getMultipleAccounts([recordAddress, asset], {
      encoding: 'base64',
      commitment: options.commitment ?? 'confirmed',
    })
    .send({ abortSignal: deadlineSignal(options) });
  const [record, coreAsset] = value;
  return inspectAgentSnapshot({
    asset,
    programId,
    programSource,
    contextSlot: context.slot,
    record: record ? { owner: record.owner, data: decodeAccountData(record.data, 'agent record') } : null,
    coreAsset: coreAsset
      ? { owner: coreAsset.owner, data: decodeAccountData(coreAsset.data, 'core asset') }
      : null,
  });
}

/** Inspect accounts already read. The record address and bump are derived here, not taken from input. */
export async function inspectAgentSnapshot(snapshot: {
  asset: Address;
  programId: Address;
  programSource: AgentInspection['programSource'];
  contextSlot: bigint;
  record: AccountSnapshot | null;
  coreAsset: AccountSnapshot | null;
}): Promise<AgentInspection> {
  const { asset, programId, record, coreAsset } = snapshot;
  const [recordAddress, canonicalBump] = await agentRecordAddress(asset, programId);
  const checks: RegistryCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const result: AgentInspection = {
    asset,
    programId,
    programSource: snapshot.programSource,
    recordAddress,
    contextSlot: snapshot.contextSlot,
    agent: null,
    coreAssetOwner: null,
    checks,
  };

  if (!record) {
    add('record exists', false, `no account at ${recordAddress}`);
    return result;
  }
  add('record exists', true, `at ${recordAddress}`);
  if (record.owner !== programId) {
    add('owned by registry program', false, `owner ${record.owner}`);
    return result;
  }
  add('owned by registry program', true, `owner ${programId}`);
  try {
    result.agent = decodeAgentAccount(record.data);
    add('layout', true, 'AgentAccount');
  } catch (error) {
    add('layout', false, error instanceof Error ? error.message : 'undecodable');
    return result;
  }
  const agent = result.agent;
  add('record names this asset', agent.asset === asset, `record asset ${agent.asset}`);
  add('canonical PDA bump', agent.bump === canonicalBump, `record ${agent.bump}, derived ${canonicalBump}`);

  const coreOwner = coreAssetOwner(coreAsset);
  if (typeof coreOwner !== 'string') {
    add('core asset', false, coreOwner.problem);
    return result;
  }
  result.coreAssetOwner = coreOwner;
  add('core asset', true, `Metaplex Core AssetV1 owned by ${coreOwner}`);
  add('cached owner is current', agent.owner === coreOwner, `record ${agent.owner}, asset ${coreOwner}`);
  return result;
}

async function registryProgram(
  rpc: SolanaRpc,
  options: ReadOptions & { programId?: string },
): Promise<{ programId: Address; programSource: AgentInspection['programSource'] }> {
  if (options.programId !== undefined) {
    return { programId: parseAddress(options.programId, 'programId'), programSource: 'configured' };
  }
  const identity = await getClusterIdentity(rpc, options);
  if (identity.simulator === null && identity.network === SOLANA_NETWORKS.devnet) {
    return { programId: AGENT_REGISTRY_PROGRAMS.devnet, programSource: 'devnet' };
  }
  if (identity.simulator === null && identity.network === SOLANA_NETWORKS.mainnet) {
    return { programId: AGENT_REGISTRY_PROGRAMS.mainnet, programSource: 'mainnet' };
  }
  throw new Error(
    `no known agent registry on ${identity.network}${identity.simulator ? ` (${identity.simulator})` : ''}: pass programId`,
  );
}

function coreAssetOwner(account: AccountSnapshot | null): Address | { problem: string } {
  if (!account) return { problem: 'no Core asset account' };
  if (account.owner !== MPL_CORE_PROGRAM) return { problem: `owner ${account.owner} is not Metaplex Core` };
  if (account.data.length < 33 || account.data[0] !== CORE_ASSET_V1) return { problem: 'not a Core AssetV1' };
  return ADDRESS.decode(account.data.subarray(1, 33));
}

function flag(value: number, field: string): boolean {
  if (value !== 0 && value !== 1) throw new Error(`AgentAccount ${field} is not a boolean`);
  return value === 1;
}
