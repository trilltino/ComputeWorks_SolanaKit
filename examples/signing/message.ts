// npm run example:message
// Ordinary Ed25519 signing with a fresh development key: sign exact bytes, verify, then
// show that a changed message and a different key both fail. No network. This is plain
// cryptography, not hardware attestation: it says nothing about where the key lives.
import { generateDevKey, signMessage, verifyMessage } from '../../src/solana/index.ts';

const key = await generateDevKey();
const other = await generateDevKey();
const message = new TextEncoder().encode(
  '{"tool":"get_sol_balance","address":"11111111111111111111111111111111"}',
);
const signature = await signMessage(key, message);
const tampered = new TextEncoder().encode(
  '{"tool":"get_sol_balance","address":"So11111111111111111111111111111111111111112"}',
);

const results = {
  'signed message, right key': await verifyMessage(key.address, message, signature),
  'modified message': await verifyMessage(key.address, tampered, signature),
  'different key': await verifyMessage(other.address, message, signature),
};
console.log(`signer ${key.address}`);
console.log(`signature ${Buffer.from(signature).toString('base64')}`);
for (const [name, ok] of Object.entries(results)) console.log(`${ok ? 'VALID  ' : 'INVALID'} ${name}`);
if (!results['signed message, right key'] || results['modified message'] || results['different key']) {
  process.exitCode = 1;
}
