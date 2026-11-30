// Public Solana agent registry (ERC-8004) primitives: read-only identity inspection and bounded
// retrieval of untrusted metadata. Independent of confidential-compute/: a registry identity and
// an attested signer prove different things, and nothing here binds them.
export {
  agentRecordAddress,
  decodeAgentAccount,
  inspectAgent,
  inspectAgentSnapshot,
  AGENT_REGISTRY_PROGRAMS,
  MPL_CORE_PROGRAM,
  type AgentInspection,
  type AgentRecord,
  type RegistryCheck,
} from './identity.ts';
export {
  fetchAgentMetadata,
  resolveMetadataUrl,
  REGISTRATION_TYPE,
  type AgentMetadata,
  type AgentMetadataOptions,
} from './metadata.ts';
