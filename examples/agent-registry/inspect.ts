// npm run example:agent-registry -- <AGENT_ASSET> [--metadata]
// Reads an agent's ERC-8004 registry record and its Metaplex Core asset in one snapshot (devnet by
// default; SOLANA_RPC_URL selects the cluster, AGENT_REGISTRY_PROGRAM_ID overrides the registry)
// and reports each consistency check. With --metadata it also fetches the registration file the
// record points to, through AGENT_REGISTRY_IPFS_GATEWAY for ipfs:// URIs. Everything the agent
// published is untrusted data, and a registration proves nothing about how the agent behaves.
import { fetchAgentMetadata, inspectAgent } from '../../agent-registry/index.ts';
import { createRpc, safeErrorMessage } from '../../solana/index.ts';

async function main(asset: string, withMetadata: boolean) {
  const programId = process.env.AGENT_REGISTRY_PROGRAM_ID;
  const inspection = await inspectAgent(createRpc(process.env.SOLANA_RPC_URL), asset, {
    ...(programId ? { programId } : {}),
  });
  console.log(
    `Registry ${inspection.programId} (${inspection.programSource}), slot ${inspection.contextSlot}`,
  );
  console.log(`Record ${inspection.recordAddress}`);
  for (const check of inspection.checks)
    console.log(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}`);
  const consistent = inspection.checks.every((check) => check.ok);
  const { agent } = inspection;
  if (agent) {
    console.log(`  name ${JSON.stringify(agent.name)}, owner ${agent.owner}, creator ${agent.creator}`);
    console.log(`  operational wallet ${agent.agentWallet ?? 'none'}, collection ${agent.collection}`);
    console.log(`  metadata URI ${JSON.stringify(agent.agentUri)} (untrusted)`);
    console.log(
      `  feedback ${agent.feedback.count}, responses ${agent.responses.count}, revocations ${agent.revocations.count}`,
    );
  }
  console.log(`IDENTITY CONSISTENT: ${consistent ? 'yes' : 'no'}`);
  if (!consistent) process.exitCode = 1;

  if (withMetadata && agent?.agentUri) {
    const gateway = process.env.AGENT_REGISTRY_IPFS_GATEWAY;
    const metadata = await fetchAgentMetadata(agent.agentUri, gateway ? { ipfsGateway: gateway } : {});
    console.log(`Metadata from ${metadata.url} (untrusted):`);
    console.log(JSON.stringify(metadata, null, 2));
    console.log(`  name matches the record: ${metadata.name === agent.name ? 'yes' : 'no'}`);
    console.log(
      `  lists this asset in registrations: ${metadata.registrations.some((entry) => entry.agentId === inspection.asset) ? 'yes' : 'no'}`,
    );
  }
  console.log('A registration does not show hardware-backed execution, authorisation or safe behaviour.');
}

const asset = process.argv[2];
if (!asset) {
  console.error('Usage: npm run example:agent-registry -- <AGENT_ASSET> [--metadata]');
  process.exitCode = 1;
} else {
  await main(asset, process.argv.includes('--metadata')).catch((error: unknown) => {
    console.error('Agent inspection failed:', safeErrorMessage(error));
    process.exitCode = 1;
  });
}
