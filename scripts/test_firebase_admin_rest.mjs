// scripts/test_firebase_admin_rest.mjs
// Automated verification for high-performance Firestore REST Client in lib/firebaseAdmin.js

import assert from 'assert';
import adminCompat, { getAdminDb, getAdminAuth, FieldValue, FirestoreDocument, FirestoreCollection, FirestoreQuery, FirestoreWriteBatch } from '../lib/firebaseAdmin.js';

console.log('🧪 RUNNING FIRESTORE REST CLIENT UNIT TESTS...\n');

// 1. Verify FieldValue Sentinels
{
  const del = FieldValue.delete();
  assert.strictEqual(del.__type, 'delete');

  const union = FieldValue.arrayUnion('group1', 'group2');
  assert.strictEqual(union.__type, 'arrayUnion');
  assert.deepStrictEqual(union.values, ['group1', 'group2']);

  const remove = FieldValue.arrayRemove('group1');
  assert.strictEqual(remove.__type, 'arrayRemove');
  assert.deepStrictEqual(remove.values, ['group1']);

  console.log('✅ 1. FieldValue sentinels verified.');
}

// 2. Verify Document & Subcollection Reference Chaining + Collection.add()
{
  const doc = new FirestoreDocument('users/test_uid_123');
  assert.strictEqual(doc.id, 'test_uid_123');
  assert.strictEqual(doc.path, 'users/test_uid_123');
  assert.strictEqual(doc.ref, doc);

  const subCol = doc.collection('transactions');
  assert.strictEqual(subCol.path, 'users/test_uid_123/transactions');
  assert.strictEqual(typeof subCol.add, 'function', 'FirestoreCollection must implement .add()');

  const subDoc = subCol.doc('tx_999');
  assert.strictEqual(subDoc.id, 'tx_999');
  assert.strictEqual(subDoc.path, 'users/test_uid_123/transactions/tx_999');

  const autoDoc = subCol.doc();
  assert(/^[A-Za-z0-9]{20}$/.test(autoDoc.id), 'Auto-generated Firestore ID must be 20 alphanumeric chars');

  // Verify Path Traversal Guard blocks '..', '?', '#', whitespace
  assert.throws(() => new FirestoreDocument('users/../secret'), /Invalid Firestore path/);
  assert.throws(() => subCol.doc('abc?admin=true'), /Invalid Firestore path/);
  assert.throws(() => subCol.doc('abc#frag'), /Invalid Firestore path/);

  console.log('✅ 2. Document, Subcollection, .add(), and Path Traversal defense verified.');
}

// 3. Verify Query Builder
{
  const col = new FirestoreCollection('users');
  const q = col.where('telegramChatId', '==', '12345678')
               .orderBy('createdAt', 'desc')
               .limit(5);

  assert.strictEqual(q.path, 'users');
  assert.strictEqual(q.filters.length, 1);
  assert.strictEqual(q.filters[0].field, 'telegramChatId');
  assert.strictEqual(q.filters[0].value, '12345678');
  assert.strictEqual(q.orders.length, 1);
  assert.strictEqual(q.orders[0].direction, 'desc');
  assert.strictEqual(q.queryLimit, 5);

  console.log('✅ 3. FirestoreQuery fluent chaining verified.');
}

// 4. Verify adminCompat interface
{
  assert(adminCompat.firestore, 'adminCompat.firestore must be defined');
  assert(adminCompat.auth, 'adminCompat.auth must be defined');
  assert(Array.isArray(adminCompat.apps), 'adminCompat.apps must be an array');
  assert.strictEqual(adminCompat.firestore.FieldValue, FieldValue);

  console.log('✅ 4. adminCompat legacy compatibility layer verified.');
}

// 5. Verify Atomic create(), updateIfUnmodified(), FirestoreWriteBatch (:commit), & disabled user rejection
{
  const cryptoMod = await import('crypto');
  const { privateKey } = cryptoMod.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const prevEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const prevKey = process.env.FIREBASE_PRIVATE_KEY;
  const prevProj = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const prevApiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
  const origFetch = global.fetch;

  process.env.FIREBASE_CLIENT_EMAIL = 'test@example.iam.gserviceaccount.com';
  process.env.FIREBASE_PRIVATE_KEY = pem;
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'test-project';
  process.env.NEXT_PUBLIC_FIREBASE_API_KEY = 'test-api-key';

  let commitPayloads = [];
  let createCalls = 0;
  const maliciousFields = JSON.parse('{"profile":{"mapValue":{"fields":{"__proto__":{"mapValue":{"fields":{"polluted":{"booleanValue":true}}}},"safe":{"stringValue":"ok"}}}}}');

  global.fetch = async (url, opts = {}) => {
    if (url.includes('oauth2.googleapis.com/token')) {
      return { ok: true, json: async () => ({ access_token: 'mock_token', expires_in: 3600 }) };
    }
    if (url.includes('currentDocument.exists=false')) {
      createCalls++;
      if (createCalls === 1) {
        return { ok: true, status: 200, json: async () => ({ updateTime: '2026-12-01T00:00:00Z' }) };
      }
      return { ok: false, status: 409, text: async () => 'ALREADY_EXISTS' };
    }
    if (url.includes('currentDocument.updateTime=')) {
      const okAttempt = url.includes(encodeURIComponent('2026-12-01T00:00:01Z'));
      return okAttempt
        ? { ok: true, status: 200, json: async () => ({}) }
        : { ok: false, status: 412, text: async () => 'FAILED_PRECONDITION' };
    }
    if (url.endsWith(':commit')) {
      const parsed = JSON.parse(opts.body);
      commitPayloads.push(parsed);
      return { ok: true, status: 200, json: async () => ({ writeResults: parsed.writes.map(() => ({})) }) };
    }
    if (url.includes('/documents/users/smuggled')) {
      return { ok: true, status: 200, json: async () => ({ fields: maliciousFields }) };
    }
    if (url.includes('identitytoolkit.googleapis.com')) {
      return { ok: true, json: async () => ({ users: [{ localId: 'uid_disabled', email: 'x@y.com', disabled: true }] }) };
    }
    return { ok: false, status: 404, text: async () => 'Not Found' };
  };

  try {
    const db = getAdminDb();
    assert(db, 'getAdminDb must initialize with service account env');

    const invalidNumericBatch = db.batch();
    assert.throws(
      () => invalidNumericBatch.set(db.collection('users').doc('u1'), { portfolioValue: Number.NaN }),
      /numeric values must be finite/,
      'Non-finite financial values must fail before being serialized as zero'
    );
    assert.throws(
      () => db.batch().set(db.collection('users').doc('u1'), { profile: JSON.parse('{"__proto__":{"admin":true}}') }),
      /Firestore field key is unsafe/,
      'Dangerous object keys must not enter Firestore write payloads'
    );
    const parsedMaliciousDoc = await db.collection('users').doc('smuggled').get();
    const safeProfile = parsedMaliciousDoc.data().profile;
    assert.strictEqual(Object.getPrototypeOf(safeProfile), Object.prototype, 'Firestore reads must not mutate object prototypes');
    assert.strictEqual(safeProfile.polluted, undefined, 'Dangerous Firestore map keys must be discarded');
    assert.strictEqual(safeProfile.safe, 'ok');

    const lockDoc = db.collection('telegram_updates').doc('999111');
    const c1 = await lockDoc.create({ updateId: 999111 });
    const c2 = await lockDoc.create({ updateId: 999111 });
    assert.strictEqual(c1.created, true, 'First atomic create() must succeed');
    assert.strictEqual(c2.created, false, 'Concurrent/duplicate create() must return created=false on 409');
    assert.strictEqual(c2.conflict, true);

    const codeDoc = db.collection('telegram_link_codes').doc('code_doc_1');
    const u1 = await codeDoc.updateIfUnmodified({ used: true }, '2026-12-01T00:00:01Z');
    const u2 = await codeDoc.updateIfUnmodified({ used: true }, 'stale-time');
    assert.strictEqual(u1.updated, true, 'Matching updateTime claim must succeed');
    assert.strictEqual(u2.updated, false, 'Stale updateTime claim must fail on 412');

    const batch = db.batch();
    batch.create(db.collection('users').doc('u1').collection('transactions').doc('tg_1_0'), { amount: 10 });
    batch.create(db.collection('users').doc('u1').collection('transactions').doc('tg_1_1'), { amount: 20 });
    const batchRes = await batch.commit();
    assert.strictEqual(batchRes.writeResults.length, 2);
    assert.strictEqual(commitPayloads.length, 1);
    assert.strictEqual(commitPayloads[0].writes.length, 2);
    assert.deepStrictEqual(commitPayloads[0].writes[0].currentDocument, { exists: false });

    const authUser = await getAdminAuth().verifyIdToken('token_disabled_user');
    assert.strictEqual(authUser, null, 'Disabled Firebase users must be rejected by getAdminAuth().verifyIdToken');

    console.log('✅ 5. Atomic create(), optimistic updateIfUnmodified(), batch :commit, and disabled user rejection verified.');
  } finally {
    global.fetch = origFetch;
    if (prevEmail === undefined) delete process.env.FIREBASE_CLIENT_EMAIL; else process.env.FIREBASE_CLIENT_EMAIL = prevEmail;
    if (prevKey === undefined) delete process.env.FIREBASE_PRIVATE_KEY; else process.env.FIREBASE_PRIVATE_KEY = prevKey;
    if (prevProj === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID; else process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = prevProj;
    if (prevApiKey === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_API_KEY; else process.env.NEXT_PUBLIC_FIREBASE_API_KEY = prevApiKey;
  }
}

console.log('\n🎉 ALL FIRESTORE REST TESTS PASSED 100%!');
