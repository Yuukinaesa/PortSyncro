import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const previousEnv = {
  nodeEnv: process.env.NODE_ENV,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
  privateKey: process.env.FIREBASE_PRIVATE_KEY,
  encryptionKey: process.env.ENCRYPTION_KEY
};
const originalFetch = global.fetch;

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.NODE_ENV = 'test';
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'portsyncro-session-cas-test';
process.env.FIREBASE_CLIENT_EMAIL = 'session-cas-test@portsyncro.invalid';
process.env.FIREBASE_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

let sessionFields = null;
let updateTime = '2026-12-06T00:00:01.000000Z';
const casUpdateTimes = [];

global.fetch = async (url, options = {}) => {
  if (url.includes('oauth2.googleapis.com/token')) {
    return { ok: true, status: 200, json: async () => ({ access_token: 'session-cas-token', expires_in: 3600 }) };
  }
  if (url.includes('/documents/users/')) {
    return { ok: false, status: 404, json: async () => ({}) };
  }
  if (url.includes('/documents/auth_sessions/')) {
    if (!options.method || options.method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ fields: sessionFields, updateTime })
      };
    }

    const requestUrl = new URL(url);
    if (requestUrl.searchParams.has('currentDocument.updateTime')) {
      const expectedUpdateTime = requestUrl.searchParams.get('currentDocument.updateTime');
      casUpdateTimes.push(expectedUpdateTime);
      if (expectedUpdateTime !== updateTime) {
        return { ok: false, status: 412, text: async () => 'FAILED_PRECONDITION' };
      }
      const updates = JSON.parse(options.body).fields;
      sessionFields = { ...sessionFields, ...updates };
      updateTime = `2026-12-06T00:00:0${casUpdateTimes.length + 1}.000000Z`;
      return { ok: true, status: 200, json: async () => ({ updateTime }) };
    }

    sessionFields = JSON.parse(options.body).fields;
    return { ok: true, status: 200, json: async () => ({ updateTime }) };
  }
  throw new Error(`Unexpected request in session rotation test: ${url}`);
};

try {
  const { issueSessionCookie, rotateSessionCookie, __resetServerSessionStoreForTests } = await import('../lib/serverSession.js');
  const responseHeaders = new Map();
  const res = {
    setHeader: (name, value) => responseHeaders.set(name.toLowerCase(), value),
    getHeader: name => responseHeaders.get(name.toLowerCase())
  };
  const req = { headers: { 'x-forwarded-proto': 'https', cookie: '' }, socket: {} };
  const currentCookie = () => {
    const header = responseHeaders.get('set-cookie');
    const latest = Array.isArray(header) ? header.at(-1) : header;
    return String(latest).split(';', 1)[0];
  };

  await issueSessionCookie(req, res, { uid: 'uid-session-cas-test' });
  const initialCookie = currentCookie();
  assert.match(initialCookie, /^portsyncro_refresh=/);

  req.headers.cookie = initialCookie;
  const firstRotation = await rotateSessionCookie(req, res, { expectedUid: 'uid-session-cas-test' });
  assert.equal(firstRotation.ok, true, 'first session rotation should succeed');
  const firstCookie = currentCookie();
  req.headers.cookie = firstCookie;

  const secondRotation = await rotateSessionCookie(req, res, { expectedUid: 'uid-session-cas-test' });
  assert.equal(secondRotation.ok, true, 'subsequent session rotation should succeed');
  assert.deepEqual(casUpdateTimes, [
    '2026-12-06T00:00:01.000000Z',
    '2026-12-06T00:00:02.000000Z'
  ], 'every rotation must use Firestore’s current updateTime precondition');

  __resetServerSessionStoreForTests();
  process.env.NODE_ENV = 'production';
  delete process.env.FIREBASE_CLIENT_EMAIL;
  delete process.env.FIREBASE_PRIVATE_KEY;
  await assert.rejects(
    async () => (await import('../lib/serverSession.js')).getRevokedBeforeMs('uid-no-persistent-store', { bypassCache: true }),
    /Persistent session store is unavailable/,
    'production session checks must fail closed when the persistent store is not configured'
  );

  console.log('Session rotation CAS and production fail-closed checks passed.');
} finally {
  global.fetch = originalFetch;
  if (previousEnv.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousEnv.nodeEnv;
  if (previousEnv.projectId === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID; else process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = previousEnv.projectId;
  if (previousEnv.clientEmail === undefined) delete process.env.FIREBASE_CLIENT_EMAIL; else process.env.FIREBASE_CLIENT_EMAIL = previousEnv.clientEmail;
  if (previousEnv.privateKey === undefined) delete process.env.FIREBASE_PRIVATE_KEY; else process.env.FIREBASE_PRIVATE_KEY = previousEnv.privateKey;
  if (previousEnv.encryptionKey === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = previousEnv.encryptionKey;
}
