// Recent SlotHashes entries used as confidential-compute nonces at revision 53e4e42.
// Evidence must land within the verifier's 150-slot freshness window.
import { getBase58Encoder } from '@solana/kit';
import { getSysvarSlotHashesDecoder, SYSVAR_SLOT_HASHES_ADDRESS } from '@solana/sysvars';
import { decodeAccountData, deadlineSignal, type ReadOptions, type SolanaRpc } from '../solana/rpc.ts';

/** Oldest SlotHashes entry the verifier accepts, in slots behind the executing slot. */
export const MAX_NONCE_AGE_SLOTS = 150n;
const SYSVAR_PROGRAM = 'Sysvar1111111111111111111111111111111111111';

export interface SlotHashNonce {
  /** Slot of the newest SlotHashes entry. */
  slot: bigint;
  /** Its bank hash: 32 bytes. */
  slotHash: Uint8Array;
  /** RPC context slot of the read. */
  contextSlot: bigint;
}

/** The newest SlotHashes entry, read at `confirmed` by default. One RPC call. */
export async function getSlotHashNonce(rpc: SolanaRpc, options: ReadOptions = {}): Promise<SlotHashNonce> {
  const { context, value } = await rpc
    .getAccountInfo(SYSVAR_SLOT_HASHES_ADDRESS, {
      encoding: 'base64',
      commitment: options.commitment ?? 'confirmed',
    })
    .send({ abortSignal: deadlineSignal(options) });
  if (!value || value.owner !== SYSVAR_PROGRAM) throw new Error('SlotHashes sysvar is missing or malformed');
  const [newest] = getSysvarSlotHashesDecoder().decode(decodeAccountData(value.data, 'SlotHashes data'));
  if (!newest) throw new Error('SlotHashes sysvar is empty');
  if (newest.slot > context.slot || context.slot - newest.slot > MAX_NONCE_AGE_SLOTS) {
    throw new Error(`SlotHashes entry ${newest.slot} is not fresh at context slot ${context.slot}`);
  }
  return {
    slot: newest.slot,
    slotHash: Uint8Array.from(getBase58Encoder().encode(newest.hash)),
    contextSlot: context.slot,
  };
}
