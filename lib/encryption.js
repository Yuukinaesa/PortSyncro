// lib/encryption.js
// Encryption utilities for sensitive data
// SECURITY: This module should ONLY be used server-side

import crypto from 'crypto';

// Runtime check to prevent client-side usage
const isServer = typeof window === 'undefined';

// Return keys in priority order. A 64-character hex key is the canonical
// production format. The second candidate preserves decryption of envelopes
// created by older versions that treated the first 32 hex characters as UTF-8.
const getEncryptionKeyCandidates = () => {
  // SECURITY: Prevent encryption operations on client-side
  if (!isServer) {
    throw new Error('Encryption operations are not allowed on the client-side');
  }

  // SECURITY: Use server-only environment variable (no NEXT_PUBLIC_ prefix)
  const envKey = process.env.ENCRYPTION_KEY;
  if (envKey) {
    if (envKey.length === 64 && /^[0-9a-f]{64}$/i.test(envKey)) {
      return [
        Buffer.from(envKey, 'hex'),
        Buffer.from(envKey.slice(0, 32), 'utf8')
      ];
    }

    // Preserve existing 32-character raw keys.
    if (envKey.length === 32) return [Buffer.from(envKey, 'utf8')];

    if (process.env.NODE_ENV === 'production') {
      throw new Error('ENCRYPTION_KEY must be 32 raw characters or 64 hexadecimal characters');
    }
    if (envKey.length >= 32) return [Buffer.from(envKey.slice(0, 32), 'utf8')];
    return [Buffer.from(envKey.padEnd(32, '0'), 'utf8')];
  }

  // In production, throw error if no encryption key is set
  if (process.env.NODE_ENV === 'production') {
    throw new Error('ENCRYPTION_KEY environment variable is required in production');
  }

  // Development fallback - generate a random key (consistent per process)
  if (!globalThis.__devEncryptionKey) {
    // Silent key generation in development - only for non-production use
    globalThis.__devEncryptionKey = crypto.randomBytes(32).toString('hex').substring(0, 32);
  }
  return [Buffer.from(globalThis.__devEncryptionKey.substring(0, 32), 'utf8')];
};

// Encrypt sensitive data (AES-256-GCM)
export const encryptData = (data) => {
  try {
    if (!data) return null;

    const key = getEncryptionKeyCandidates()[0];
    // NIST recommends 12 bytes (96 bits) for AES-GCM IV
    const ivGcm = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv('aes-256-gcm', key, ivGcm);

    let encrypted = cipher.update(JSON.stringify(data), 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const authTag = cipher.getAuthTag();

    return {
      encrypted,
      iv: ivGcm.toString('hex'),
      authTag: authTag.toString('hex'),
      algorithm: 'aes-256-gcm'
    };
  } catch (error) {
    // Silent fail in production - return null for error handling upstream
    // In development, error would be visible via debugger
    return null;
  }
};

// Decrypt sensitive data (Strictly Authenticated AES-256-GCM with full 128-bit authTag & 96-bit IV enforcement)
export const decryptData = (encryptedData) => {
  try {
    if (!encryptedData || typeof encryptedData.encrypted !== 'string' || typeof encryptedData.iv !== 'string' || typeof encryptedData.authTag !== 'string') {
      return null;
    }
    if (encryptedData.algorithm && encryptedData.algorithm !== 'aes-256-gcm') {
      return null;
    }

    const iv = Buffer.from(encryptedData.iv, 'hex');
    const authTag = Buffer.from(encryptedData.authTag, 'hex');
    if (iv.length !== 12 || authTag.length !== 16) {
      return null;
    }

    for (const key of getEncryptionKeyCandidates()) {
      if (key.length !== 32) continue;
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
        decipher.setAuthTag(authTag);

        let decrypted = decipher.update(encryptedData.encrypted, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return JSON.parse(decrypted);
      } catch {
        // Try the legacy key representation only when the canonical key fails.
      }
    }

    return null;
  } catch (error) {
    // Silent fail in production - prevents information disclosure
    return null;
  }
};

// Hash sensitive data (one-way)
export const hashData = (data, salt = null) => {
  try {
    if (!data) return null;

    const dataString = typeof data === 'string' ? data : JSON.stringify(data);
    const saltToUse = salt || crypto.randomBytes(16).toString('hex');

    // Upgrade to SHA-512 for generic data hashing
    const hash = crypto.createHash('sha512');
    hash.update(dataString + saltToUse);

    return {
      hash: hash.digest('hex'),
      salt: saltToUse
    };
  } catch (error) {
    // Silent fail - return null for security
    return null;
  }
};

// Verify hashed data
export const verifyHash = (data, hash, salt) => {
  try {
    if (!data || !hash || !salt) return false;

    const dataString = typeof data === 'string' ? data : JSON.stringify(data);
    const verifyHashResult = hashData(dataString, salt);

    if (!verifyHashResult) return false;

    const hashBuffer = Buffer.from(hash, 'hex');
    const resultBuffer = Buffer.from(verifyHashResult.hash, 'hex');

    if (hashBuffer.length !== resultBuffer.length) return false;
    return crypto.timingSafeEqual(hashBuffer, resultBuffer);
  } catch (error) {
    // Silent fail - return false for security
    return false;
  }
};

// Secure random string generator
export const generateSecureToken = (length = 32) => {
  return crypto.randomBytes(length).toString('hex');
};

// Secure password hashing - PBKDF2 (NIST recommended)
export const hashPassword = (password, salt = null) => {
  if (!password) return null;
  const saltToUse = salt || crypto.randomBytes(16).toString('hex');
  const iterations = 100000;
  const keyLen = 64;
  const digest = 'sha512';

  const derivedKey = crypto.pbkdf2Sync(password, saltToUse, iterations, keyLen, digest);

  return {
    hash: derivedKey.toString('hex'),
    salt: saltToUse,
    iterations: iterations,
    digest: digest
  };
};

// Verify password
export const verifyPassword = (password, hash, salt) => {
  if (!password || !hash || !salt) return false;

  // Check if it's the old format (SHA256) or new PBKDF2
  // If we were doing a migration we would check here. 
  // For now assuming all new passwords or this is the first secure impl.
  // If strict Enterprise, we assume standard usage:

  const result = hashPassword(password, salt);
  // Note: constant-time comparison is better but simple string compare is often used in JS context.
  // For strict security, use crypto.timingSafeEqual

  const hashBuffer = Buffer.from(hash, 'hex');
  const resultBuffer = Buffer.from(result.hash, 'hex');

  if (hashBuffer.length !== resultBuffer.length) return false;

  return crypto.timingSafeEqual(hashBuffer, resultBuffer);
};

// Encrypt sensitive fields in objects
export const encryptSensitiveFields = (obj, fieldsToEncrypt = []) => {
  if (!obj || typeof obj !== 'object') return obj;

  const encrypted = { ...obj };

  fieldsToEncrypt.forEach(field => {
    if (encrypted[field]) {
      const encryptedValue = encryptData(encrypted[field]);
      if (encryptedValue) {
        encrypted[field] = encryptedValue;
      }
    }
  });

  return encrypted;
};

// Decrypt sensitive fields in objects
export const decryptSensitiveFields = (obj, fieldsToDecrypt = []) => {
  if (!obj || typeof obj !== 'object') return obj;

  const decrypted = { ...obj };

  fieldsToDecrypt.forEach(field => {
    if (decrypted[field] && typeof decrypted[field] === 'object') {
      const decryptedValue = decryptData(decrypted[field]);
      if (decryptedValue) {
        decrypted[field] = decryptedValue;
      }
    }
  });

  return decrypted;
};
