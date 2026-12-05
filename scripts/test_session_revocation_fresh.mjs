import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const priorEnv = {
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
  privateKey: process.env.FIREBASE_PRIVATE_KEY,
  serverApiKey: process.env.FIREBASE_SERVER_API_KEY,
  nodeEnv: process.env.NODE_ENV
};

const projectId = 'portsyncro-revocation-test';
const uid = 'uid-revocation-test';
const kid = 'revocation-test-key';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

const nowSec = Math.floor(Date.now() / 1000);
const issuedAt = nowSec - 10;
const jwtHeader = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
const jwtPayload = Buffer.from(JSON.stringify({
  aud: projectId,
  iss: `https://securetoken.google.com/${projectId}`,
  sub: uid,
  iat: issuedAt,
  exp: nowSec + 3600,
  auth_time: issuedAt
})).toString('base64url');
const jwtInput = `${jwtHeader}.${jwtPayload}`;
const jwtSignature = crypto.createSign('RSA-SHA256').update(jwtInput).sign(privateKey, 'base64url');
const accessToken = `${jwtInput}.${jwtSignature}`;

let remoteRevokedAt = null;
let firestoreReads = 0;
const originalFetch = global.fetch;

process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = projectId;
process.env.FIREBASE_CLIENT_EMAIL = 'revocation-test@portsyncro.invalid';
process.env.FIREBASE_PRIVATE_KEY = privateKey;
delete process.env.FIREBASE_SERVER_API_KEY;
process.env.NODE_ENV = 'test';

global.fetch = async (url) => {
  if (url.includes('securetoken@system.gserviceaccount.com')) {
    return {
      ok: true,
      headers: { get: () => 'public, max-age=3600' },
      json: async () => ({ [kid]: publicKey })
    };
  }
  if (url.includes('oauth2.googleapis.com/token')) {
    return { ok: true, status: 200, json: async () => ({ access_token: 'test-service-token', expires_in: 3600 }) };
  }
  if (url.includes(`documents/users/${uid}`)) {
    firestoreReads++;
    const fields = remoteRevokedAt
      ? { sessionsInvalidatedAt: { timestampValue: remoteRevokedAt } }
      : {};
    return { ok: true, status: 200, json: async () => ({ fields }) };
  }
  return { ok: false, status: 404 };
};

try {
  const { authenticateApiRequest, getRevokedBeforeMs, __resetServerSessionStoreForTests } = await import('../lib/serverSession.js');
  __resetServerSessionStoreForTests();

  assert.equal(await getRevokedBeforeMs(uid, { bypassCache: true }), 0);
  assert.equal(firestoreReads, 1, 'first check should cache the pre-revocation state');

  remoteRevokedAt = new Date((issuedAt + 5) * 1000).toISOString();
  const verifiedUser = await authenticateApiRequest({
    headers: { authorization: `Bearer ${accessToken}` }
  });

  assert.equal(verifiedUser, null, 'an access token must be rejected after remote revoke-all updates Firestore');
  assert.equal(firestoreReads, 2, 'API authentication must bypass stale per-instance revocation cache');
  console.log('Fresh cross-instance session revocation check passed.');

  __resetServerSessionStoreForTests();
} finally {
  global.fetch = originalFetch;
  if (priorEnv.projectId === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  else process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = priorEnv.projectId;
  if (priorEnv.clientEmail === undefined) delete process.env.FIREBASE_CLIENT_EMAIL;
  else process.env.FIREBASE_CLIENT_EMAIL = priorEnv.clientEmail;
  if (priorEnv.privateKey === undefined) delete process.env.FIREBASE_PRIVATE_KEY;
  else process.env.FIREBASE_PRIVATE_KEY = priorEnv.privateKey;
  if (priorEnv.serverApiKey === undefined) delete process.env.FIREBASE_SERVER_API_KEY;
  else process.env.FIREBASE_SERVER_API_KEY = priorEnv.serverApiKey;
  if (priorEnv.nodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = priorEnv.nodeEnv;
}
