// V3 action commitments of Solana Confidential Compute ("effective privilege",
// domain "solana-confidential-compute:action:v1\0"). Ported from
// solana-foundation/confidential-compute (Apache-2.0) at
// 53e4e42dd4557013af2fb5781d652bb434f77550, sdks/typescript/src/index.ts (hashAction,
// hashCompiledAction, computeCommitment). Must stay byte-identical to upstream: the
// tests check upstream's vectors. Upstream rejects V1 and V2 digests, so they are omitted.
import { createHash } from 'node:crypto';
import { address, getAddressEncoder, type Address } from '@solana/kit';
import { isSignerIndex, isWritableIndex, messageProblem, type CompiledMessage } from '../solana/message.ts';

export const ACTION_COMMITMENT_DOMAIN = new TextEncoder().encode('solana-confidential-compute:action:v1\0');
const UPGRADEABLE_LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');

// Solana 2.3.1 ReservedAccountKeys, as listed upstream: a requested write to any of these is rejected.
const RESERVED: ReadonlySet<string> = new Set([
  'AddressLookupTab1e1111111111111111111111111',
  'BPFLoader2111111111111111111111111111111111',
  'BPFLoader1111111111111111111111111111111111',
  'BPFLoaderUpgradeab1e11111111111111111111111',
  'ComputeBudget111111111111111111111111111111',
  'Config1111111111111111111111111111111111111',
  'Ed25519SigVerify111111111111111111111111111',
  'Feature111111111111111111111111111111111111',
  'LoaderV411111111111111111111111111111111111',
  'NativeLoader1111111111111111111111111111111',
  'KeccakSecp256k11111111111111111111111111111',
  'Secp256r1SigVerify1111111111111111111111111',
  'StakeConfig11111111111111111111111111111111',
  'Stake11111111111111111111111111111111111111',
  '11111111111111111111111111111111',
  'Vote111111111111111111111111111111111111111',
  'Sysvar1111111111111111111111111111111111111',
  'SysvarC1ock11111111111111111111111111111111',
  'SysvarEpochRewards1111111111111111111111111',
  'SysvarEpochSchedu1e111111111111111111111111',
  'SysvarFees111111111111111111111111111111111',
  'Sysvar1nstructions1111111111111111111111111',
  'SysvarLastRestartS1ot1111111111111111111111',
  'SysvarRecentB1ockHashes11111111111111111111',
  'SysvarRent111111111111111111111111111111111',
  'SysvarRewards111111111111111111111111111111',
  'SysvarS1otHashes111111111111111111111111111',
  'SysvarS1otHistory11111111111111111111111111',
  'SysvarStakeHistory1111111111111111111111111',
  'ZkTokenProof1111111111111111111111111111111',
  'ZkE1Gama1Proof11111111111111111111111111111',
]);

const sha256 = (...parts: Uint8Array[]): Uint8Array => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
};
const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
};

export interface ActionAccount {
  address: Address;
  isSigner: boolean;
  isWritable: boolean;
}

/** V3 action digest over the account metas in order (duplicates included), the discriminator and the data. */
export function hashAction(
  discriminator: Uint8Array,
  accounts: readonly ActionAccount[],
  data: Uint8Array,
): Uint8Array {
  const enc = getAddressEncoder();
  const metas = accounts.flatMap((a) => [
    new Uint8Array(enc.encode(a.address)),
    Uint8Array.of(Number(a.isSigner), Number(a.isWritable)),
  ]);
  return sha256(
    ACTION_COMMITMENT_DOMAIN,
    u32(accounts.length),
    ...metas,
    u32(discriminator.length + data.length),
    discriminator,
    data,
  );
}

/** SHA-256(slotHash || actionHash || consumerProgramId): what the hardware report binds in Mode B. */
export function computeCommitment(
  slotHash: Uint8Array,
  actionHash: Uint8Array,
  consumerProgram: Address,
): Uint8Array {
  if (slotHash.length !== 32 || actionHash.length !== 32) {
    throw new RangeError('slot hash and action hash must be 32 bytes');
  }
  return sha256(slotHash, actionHash, new Uint8Array(getAddressEncoder().encode(consumerProgram)));
}

/**
 * Upstream hashCompiledAction: the action hash of instruction `consumerIndex` with the
 * runtime's effective privileges. A requested write survives only if the account is
 * not a program id in this message (unless the upgradeable loader is present), and a
 * write to a reserved account is an error. Legacy and v0 messages without lookup tables only.
 */
export function hashCompiledAction(message: CompiledMessage, consumerIndex: number): Uint8Array {
  if (message.version === 1) {
    throw new Error('unsupported: upstream defines this digest for legacy and v0 messages only');
  }
  if (message.lookupAccountCount > 0) throw new Error('unsupported: unresolved address lookup tables');
  const problem = messageProblem(message);
  if (problem || message.staticAccounts.length > 256) {
    throw new Error(`malformed message${problem ? `: ${problem}` : ''}`);
  }
  const keys = message.staticAccounts;
  const ixs = message.instructions;
  const ix = Number.isInteger(consumerIndex) ? ixs[consumerIndex] : undefined;
  if (!ix) throw new Error('invalid consumer index');
  const upgradeable = keys.includes(UPGRADEABLE_LOADER);
  const accounts = ix.accountIndices.map((i): ActionAccount => {
    const key = keys[i] as Address;
    const requested = isWritableIndex(message, i);
    if (requested && RESERVED.has(key)) throw new Error('writable reserved account');
    return {
      address: key,
      isSigner: isSignerIndex(message, i),
      isWritable: requested && (upgradeable || !ixs.some((o) => o.programIndex === i)),
    };
  });
  return hashAction(new Uint8Array(), accounts, ix.data);
}
