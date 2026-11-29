const DEVNET = 'https://api.devnet.solana.com';

export function parseBalanceArgs(input: unknown): string {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Expected a single address argument');
  }
  const args = input as Record<string, unknown>;
  if (Object.keys(args).length !== 1 || !Object.hasOwn(args, 'address') ||
      typeof args.address !== 'string' || args.address.length < 32 || args.address.length > 44 ||
      !/^[1-9A-HJ-NP-Za-km-z]+$/.test(args.address)) {
    throw new Error('Expected a base58 Solana address');
  }
  return args.address;
}

export async function getBalance(input: unknown) {
  const wallet = parseBalanceArgs(input);
  const { address, createSolanaRpc } = await import('@solana/kit');
  const rpc = createSolanaRpc(DEVNET);
  const { value, context } = await rpc.getBalance(address(wallet), {
    commitment: 'confirmed',
  }).send({ abortSignal: AbortSignal.timeout(15_000) });
  return { address: wallet, lamports: value.toString(), slot: context.slot.toString(), cluster: 'devnet' };
}
