// Independent verifier for a Solana Confidential Compute Mode A signer.
//
// Checks (all must pass): Ed25519 signature over the exact message bytes; the
// attested-signer PDA for that key exists on-chain, is owned by the pinned
// verifier program, names the same key, matches the pinned platform and
// workload measurement, and has not expired (slot and unix time).
//
// Trust anchors come from the environment / constants below, NEVER from the
// evidence file. Layout and seeds: solana-foundation/confidential-compute
// (Apache-2.0), sdks/typescript README, "AttestedSignerAccount (154 bytes)".
//
// This does NOT re-verify the hardware report (the on-chain verifier did that
// at registration) and proves nothing about what the workload did or could do.
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Upstream devnet deployment; may change. Override with VERIFIER_PROGRAM_ID.
export const DEFAULT_VERIFIER_PROGRAM_ID = 'EKfHCTnsbRQfURsdmzkmuoxUx7DVt8WsQ5X7t49ZZZh';
export const SIGNER_SEED = 'attested_signer_v2';
const DISCRIMINATOR = Uint8Array.from([43, 255, 114, 40, 233, 28, 127, 238]);
export const ACCOUNT_SIZE = 154;
export const PLATFORMS: Record<string, number> = { 'amd-sev-snp': 1, 'aws-nitro': 2, 'intel-tdx': 5 };

export interface Evidence { message: string; signature: string; signer: string }
export interface AttestedSigner {
  signer: Uint8Array; platform: number; measurement: Uint8Array;
  expiresSlot: bigint; expiresUnix: bigint;
}

export function verifyEd25519(message: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  const key = createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKey]),
    format: 'der', type: 'spki',
  });
  return verify(null, message, key, signature);
}

export function parseAttestedSigner(data: Uint8Array): AttestedSigner {
  if (data.length !== ACCOUNT_SIZE) throw new Error(`Attested signer account must be ${ACCOUNT_SIZE} bytes`);
  if (!DISCRIMINATOR.every((b, i) => data[i] === b)) throw new Error('Not an AttestedSignerAccount (discriminator)');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    signer: data.slice(8, 40),
    platform: data[40] as number,
    measurement: data.slice(41, 89),
    expiresSlot: view.getBigUint64(137, true),
    expiresUnix: view.getBigInt64(146, true),
  };
}

export function checkAttestedSigner(
  rec: AttestedSigner,
  expected: { signer: Uint8Array; platform: number; measurement: Uint8Array },
  now: { slot: bigint; unix: bigint },
): void {
  if (!Buffer.from(rec.signer).equals(Buffer.from(expected.signer))) throw new Error('Record signer does not match evidence signer');
  if (rec.platform !== expected.platform) throw new Error('Record platform does not match expected platform');
  if (!Buffer.from(rec.measurement).equals(Buffer.from(expected.measurement))) throw new Error('Record measurement does not match expected measurement');
  if (now.slot > rec.expiresSlot) throw new Error('Attestation expired (slot)');
  if (!(rec.expiresUnix > 0n && now.unix >= 0n && now.unix < rec.expiresUnix)) throw new Error('Attestation expired (unix time)');
}

function parseEvidence(path: string): Evidence {
  const e: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof e !== 'object' || e === null) throw new Error('Evidence must be a JSON object');
  const { message, signature, signer } = e as Record<string, unknown>;
  if (typeof message !== 'string' || typeof signature !== 'string' || typeof signer !== 'string') {
    throw new Error('Evidence needs string fields: message (utf8), signature (base64), signer (base58)');
  }
  return { message, signature, signer };
}

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: npm run example:verify -- <evidence.json>');
  const expectedMeasurement = process.env.EXPECTED_MEASUREMENT ?? '';
  const platform = PLATFORMS[process.env.EXPECTED_PLATFORM ?? ''];
  if (!/^[0-9a-f]{96}$/i.test(expectedMeasurement) || platform === undefined) {
    throw new Error('Set EXPECTED_MEASUREMENT (96 hex chars) and EXPECTED_PLATFORM (amd-sev-snp|aws-nitro|intel-tdx) from a source you trust');
  }
  const { address, createSolanaRpc, getAddressEncoder, getProgramDerivedAddress } = await import('@solana/kit');
  const evidence = parseEvidence(path);
  const signer = Uint8Array.from(getAddressEncoder().encode(address(evidence.signer)));
  const message = Buffer.from(evidence.message, 'utf8');

  if (!verifyEd25519(message, Buffer.from(evidence.signature, 'base64'), signer)) throw new Error('Signature invalid');

  const programId = address(process.env.VERIFIER_PROGRAM_ID ?? DEFAULT_VERIFIER_PROGRAM_ID);
  const [pda] = await getProgramDerivedAddress({ programAddress: programId, seeds: [SIGNER_SEED, signer] });
  const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL ?? 'https://api.devnet.solana.com');
  const abortSignal = AbortSignal.timeout(15_000);
  const { value: account } = await rpc.getAccountInfo(pda, { encoding: 'base64', commitment: 'finalized' }).send({ abortSignal });
  if (!account) throw new Error('No attested signer record on-chain');
  if (account.owner !== programId) throw new Error('Record is not owned by the verifier program');
  const slot = await rpc.getSlot({ commitment: 'finalized' }).send({ abortSignal });
  const unix = await rpc.getBlockTime(slot).send({ abortSignal });

  checkAttestedSigner(
    parseAttestedSigner(Buffer.from(account.data[0], 'base64')),
    { signer, platform, measurement: Buffer.from(expectedMeasurement, 'hex') },
    { slot, unix: BigInt(unix) },
  );
  console.log(`OK: signature valid and ${evidence.signer} is attested (record ${pda}, program ${programId}).`);
  console.log('This does not show the workload was confined or followed any policy.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error('Verification failed:', error instanceof Error ? error.message : 'unknown error');
    process.exitCode = 1;
  });
}
