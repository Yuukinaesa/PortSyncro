import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'portsyncro-firestore-auth-test';
process.env.FIREBASE_CLIENT_EMAIL = 'firestore-auth-test@portsyncro.invalid';
process.env.FIREBASE_PRIVATE_KEY = 'not-a-pem-key';

const { getAdminDb } = await import('../lib/firebaseAdmin.js');
const { getRevokedBeforeMs } = await import('../lib/serverSession.js');
const db = getAdminDb();
assert.ok(db, 'configured Admin credentials should initialize the Firestore REST client');

await assert.rejects(
  () => db.collection('users').doc('uid-unavailable').get(),
  /Firestore not authenticated/,
  'an unavailable service-account token must not look like a missing document'
);
await assert.rejects(
  () => db.collection('auth_sessions').where('uid', '==', 'uid-unavailable').get(),
  /Firestore not authenticated/,
  'an unavailable service-account token must not look like an empty query'
);
await assert.rejects(
  () => getRevokedBeforeMs('uid-unavailable', { bypassCache: true }),
  /Firestore not authenticated/,
  'production session revocation checks must reject Firestore authentication failure'
);

console.log('Firestore REST auth failures no longer masquerade as empty data.');
