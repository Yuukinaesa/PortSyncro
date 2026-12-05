import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const hexKey = crypto.randomBytes(32).toString('hex');
const payload = { purpose: 'encryption-regression', uid: 'test-user', generation: 7 };
process.env.ENCRYPTION_KEY = hexKey;

const { encryptData, decryptData } = await import('../lib/encryption.js');

function encryptWithKey(key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final()
  ]);

  return {
    algorithm: 'aes-256-gcm',
    encrypted: ciphertext.toString('hex'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex')
  };
}

const envelope = encryptData(payload);
assert.ok(envelope, 'encryption should produce an authenticated envelope');

const canonicalKey = Buffer.from(hexKey, 'hex');
const canonicalDecipher = crypto.createDecipheriv(
  'aes-256-gcm',
  canonicalKey,
  Buffer.from(envelope.iv, 'hex'),
  { authTagLength: 16 }
);
canonicalDecipher.setAuthTag(Buffer.from(envelope.authTag, 'hex'));
const canonicalPlaintext = Buffer.concat([
  canonicalDecipher.update(Buffer.from(envelope.encrypted, 'hex')),
  canonicalDecipher.final()
]).toString('utf8');
assert.deepEqual(JSON.parse(canonicalPlaintext), payload, '64-character hex keys must decode to 32 AES key bytes');
assert.deepEqual(decryptData(envelope), payload, 'new envelopes should decrypt');

const legacyKey = Buffer.from(hexKey.slice(0, 32), 'utf8');
assert.deepEqual(
  decryptData(encryptWithKey(legacyKey)),
  payload,
  'existing envelopes encrypted with the previous truncated-hex key should remain readable'
);

const firstTagByte = (Number.parseInt(envelope.authTag.slice(0, 2), 16) ^ 0xff).toString(16).padStart(2, '0');
const tamperedEnvelope = { ...envelope, authTag: `${firstTagByte}${envelope.authTag.slice(2)}` };
assert.equal(decryptData(tamperedEnvelope), null, 'modified authentication tags must be rejected');

const priorNodeEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'production';
process.env.ENCRYPTION_KEY = 'z'.repeat(64);
assert.equal(encryptData(payload), null, 'production must reject malformed 64-character encryption keys');
process.env.ENCRYPTION_KEY = hexKey;
if (priorNodeEnv === undefined) delete process.env.NODE_ENV;
else process.env.NODE_ENV = priorNodeEnv;

console.log('Encryption key decoding, legacy decryption, and AES-GCM authentication checks passed.');
