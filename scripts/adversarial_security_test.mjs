// scripts/adversarial_security_test.mjs
// Full-Spectrum Adversarial Security & Logic Attack Suite (Real Stateful Firestore REST Mock)
// Verifies RBAC, Cross-Tenant Isolation, Idempotency, Atomic Commits, Full Unlink, Link Races, & Finite Bounds

import assert from 'assert';
import crypto from 'crypto';
import {
  handleUpdate,
  handleCallbackQuery,
  linkAccount,
  parseBotNumber
} from '../lib/telegramBot.js';
import telegramLinkHandler from '../pages/api/telegram-link.js';
import { normalizeNumberInput } from '../lib/utils.js';

console.log('🛡️ RUNNING ADVERSARIAL SECURITY & LOGIC ATTACK SUITE...\n');

// Minimal faithful Firestore REST v1 converter for stateful testing
function toVal(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toVal) } };
  if (typeof v === 'object') {
    const fields = {};
    for (const [k, val] of Object.entries(v)) fields[k] = toVal(val);
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function fromVal(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return parseInt(v.integerValue, 10);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(fromVal);
  if ('mapValue' in v) {
    const o = {};
    for (const [k, val] of Object.entries(v.mapValue?.fields || {})) o[k] = fromVal(val);
    return o;
  }
  return null;
}

function encodeFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) fields[k] = toVal(v);
  return fields;
}

function decodeFields(fields = {}) {
  const obj = {};
  for (const [k, v] of Object.entries(fields)) obj[k] = fromVal(v);
  return obj;
}

function createMockReqRes(method, { headers = {}, body = {}, query = {} } = {}) {
  const req = { method, headers, body, query };
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(d) { this.body = d; return this; }
  };
  return { req, res };
}

// Generate throwaway ephemeral test RSA key (non-secret runtime keypair for JWT mock)
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const testPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

const prevEnv = {
  FIREBASE_CLIENT_EMAIL: process.env.FIREBASE_CLIENT_EMAIL,
  FIREBASE_PRIVATE_KEY: process.env.FIREBASE_PRIVATE_KEY,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  NEXT_PUBLIC_FIREBASE_API_KEY: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_WEBHOOK_SECRET: process.env.TELEGRAM_WEBHOOK_SECRET
};

process.env.FIREBASE_CLIENT_EMAIL = 'test@portsyncro.iam.gserviceaccount.com';
process.env.FIREBASE_PRIVATE_KEY = testPem;
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'portsyncro-test';
process.env.NEXT_PUBLIC_FIREBASE_API_KEY = 'test-firebase-api-key';
process.env.TELEGRAM_BOT_TOKEN = '123456:mock_test_token';

const origFetch = global.fetch;

try {
  // Stateful Firestore store & interceptor state
  const store = new Map(); // docPath -> { data: {}, updateTime: string }
  let timeSeq = 1;
  let forceCommitError = false;
  const sentMessages = [];

  function setDoc(docPath, data) {
    const updateTime = `2026-12-01T00:00:${String(timeSeq++).padStart(2, '0')}.000000Z`;
    store.set(docPath, { data: { ...data }, updateTime });
    return updateTime;
  }

  function matchFilter(docData, filter) {
    if (!filter) return true;
    if (filter.compositeFilter) {
      const filters = filter.compositeFilter.filters || [];
      return filters.every(f => matchFilter(docData, f));
    }
    if (filter.fieldFilter) {
      const field = filter.fieldFilter.field.fieldPath;
      const op = filter.fieldFilter.op;
      const expected = fromVal(filter.fieldFilter.value);
      const actual = docData[field];
      if (op === 'EQUAL') return actual === expected || String(actual) === String(expected);
      if (op === 'ARRAY_CONTAINS') return Array.isArray(actual) && actual.some(x => x === expected || String(x) === String(expected));
    }
    return true;
  }

  global.fetch = async (url, opts = {}) => {
    const u = String(url);

    if (u.includes('oauth2.googleapis.com/token')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'mock_sa_token', expires_in: 3600 }) };
    }

    if (u.includes('identitytoolkit.googleapis.com/v1/accounts:lookup')) {
      const parsed = JSON.parse(opts.body || '{}');
      if (parsed.idToken === 'tok_owner') return { ok: true, status: 200, json: async () => ({ users: [{ localId: 'uid_owner', disabled: false }] }) };
      if (parsed.idToken === 'tok_other') return { ok: true, status: 200, json: async () => ({ users: [{ localId: 'uid_other', disabled: false }] }) };
      if (parsed.idToken === 'tok_disabled') return { ok: true, status: 200, json: async () => ({ users: [{ localId: 'uid_owner', disabled: true }] }) };
      return { ok: false, status: 400, json: async () => ({}) };
    }

    if (u.includes('api.telegram.org/bot')) {
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (u.endsWith('/sendMessage')) {
        sentMessages.push({ chatId: body.chat_id, text: body.text || '' });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: sentMessages.length + 1 } }) };
    }

    if (u.includes('api.frankfurter.app')) {
      return { ok: true, status: 200, json: async () => ({ rates: { IDR: 16200 } }) };
    }

    const basePrefix = 'https://firestore.googleapis.com/v1/projects/portsyncro-test/databases/(default)/documents';
    if (u.startsWith(basePrefix)) {
      const remainder = u.slice(basePrefix.length);

      // Atomic :commit
      if (remainder === ':commit') {
        if (forceCommitError) {
          return { ok: false, status: 500, text: async () => 'Simulated Firestore Commit Failure' };
        }
        const { writes = [] } = JSON.parse(opts.body || '{}');
        // Phase 1: check all preconditions atomically before mutating
        for (const w of writes) {
          const prefix = 'projects/portsyncro-test/databases/(default)/documents/';
          const docPath = (w.update?.name || w.delete || '').replace(prefix, '');
          const existing = store.get(docPath);
          if (w.currentDocument?.exists === false && existing) {
            return { ok: false, status: 409, text: async () => 'ALREADY_EXISTS' };
          }
          if (w.currentDocument?.exists === true && !existing) {
            return { ok: false, status: 404, text: async () => 'NOT_FOUND' };
          }
        }
        // Phase 2: apply writes
        const writeResults = [];
        for (const w of writes) {
          const prefix = 'projects/portsyncro-test/databases/(default)/documents/';
          const docPath = (w.update?.name || w.delete || '').replace(prefix, '');
          if (w.delete) {
            store.delete(docPath);
          } else if (w.update) {
            const incoming = decodeFields(w.update.fields);
            const cur = store.get(docPath)?.data || {};
            let next = w.updateMask?.fieldPaths ? { ...cur } : { ...incoming };
            if (w.updateMask?.fieldPaths) {
              for (const fp of w.updateMask.fieldPaths) {
                if (fp in incoming) next[fp] = incoming[fp];
                else delete next[fp];
              }
            }
            setDoc(docPath, next);
          }
          writeResults.push({ updateTime: new Date().toISOString() });
        }
        return { ok: true, status: 200, json: async () => ({ writeResults }) };
      }

      // Structured Query :runQuery
      if (remainder.endsWith(':runQuery')) {
        const parentRel = remainder.replace(/^\/?/, '').replace(/:runQuery$/, '');
        const body = JSON.parse(opts.body || '{}');
        const colId = body.structuredQuery?.from?.[0]?.collectionId;
        const prefixPath = parentRel ? `${parentRel}/${colId}/` : `${colId}/`;
        const matches = [];
        for (const [docPath, entry] of store.entries()) {
          if (!docPath.startsWith(prefixPath)) continue;
          const relId = docPath.slice(prefixPath.length);
          if (relId.includes('/')) continue; // Direct child only
          if (matchFilter(entry.data, body.structuredQuery?.where)) {
            matches.push({ docPath, entry });
          }
        }
        if (body.structuredQuery?.orderBy?.[0]) {
          const ord = body.structuredQuery.orderBy[0];
          const field = ord.field.fieldPath;
          const desc = ord.direction === 'DESCENDING';
          matches.sort((a, b) => {
            const av = String(a.entry.data[field] || '');
            const bv = String(b.entry.data[field] || '');
            return desc ? bv.localeCompare(av) : av.localeCompare(bv);
          });
        }
        const limited = body.structuredQuery?.limit ? matches.slice(0, body.structuredQuery.limit) : matches;
        return {
          ok: true,
          status: 200,
          json: async () => limited.map(m => ({
            document: {
              name: `projects/portsyncro-test/databases/(default)/documents/${m.docPath}`,
              fields: encodeFields(m.entry.data),
              updateTime: m.entry.updateTime
            }
          }))
        };
      }

      const [pathPart, queryStr] = remainder.split('?');
      const docPath = decodeURIComponent(pathPart.replace(/^\/+/, ''));
      const params = new URLSearchParams(queryStr || '');
      const method = (opts.method || 'GET').toUpperCase();

      if (method === 'GET') {
        const existing = store.get(docPath);
        if (!existing) return { ok: false, status: 404, json: async () => ({}) };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: `projects/portsyncro-test/databases/(default)/documents/${docPath}`,
            fields: encodeFields(existing.data),
            updateTime: existing.updateTime
          })
        };
      }

      if (method === 'POST') {
        const autoId = `auto_${crypto.randomBytes(6).toString('hex')}`;
        const createdPath = `${docPath}/${autoId}`;
        const body = JSON.parse(opts.body || '{}');
        const ut = setDoc(createdPath, decodeFields(body.fields));
        return {
          ok: true,
          status: 200,
          json: async () => ({ name: `projects/.../${createdPath}`, updateTime: ut })
        };
      }

      if (method === 'PATCH') {
        const existing = store.get(docPath);
        if (params.get('currentDocument.exists') === 'false' && existing) {
          return { ok: false, status: 409, text: async () => 'ALREADY_EXISTS' };
        }
        const reqUpd = params.get('currentDocument.updateTime');
        if (reqUpd && (!existing || existing.updateTime !== reqUpd)) {
          return { ok: false, status: 412, text: async () => 'FAILED_PRECONDITION' };
        }

        const body = JSON.parse(opts.body || '{}');
        const incoming = decodeFields(body.fields);
        const maskPaths = params.getAll('updateMask.fieldPaths');
        let nextData;
        if (maskPaths.length > 0) {
          nextData = { ...(existing?.data || {}) };
          for (const fp of maskPaths) {
            if (fp in incoming) nextData[fp] = incoming[fp];
            else delete nextData[fp];
          }
        } else {
          nextData = { ...incoming };
        }
        const ut = setDoc(docPath, nextData);
        return { ok: true, status: 200, json: async () => ({ name: docPath, updateTime: ut }) };
      }

      if (method === 'DELETE') {
        store.delete(docPath);
        return { ok: true, status: 200, json: async () => ({}) };
      }
    }

    return { ok: false, status: 404, text: async () => `Unhandled URL: ${u}` };
  };

  // Seed users & linked group scenario
  setDoc('users/uid_owner', { email: 'owner.secret@example.com', telegramChatId: 1001, telegramGroupChatId: -100555, telegramLinkedGroups: [-100555] });
  setDoc('users/uid_other', { email: 'other.private@example.com', telegramChatId: 3003 });
  setDoc('telegram_links/1001', { uid: 'uid_owner', email: 'owner.secret@example.com', chatId: 1001, isGroup: false });
  setDoc('telegram_links/-100555', { uid: 'uid_owner', email: 'owner.secret@example.com', chatId: -100555, isGroup: true, linkedBy: 1001, linkedViaGroup: undefined });
  setDoc('telegram_links/3003', { uid: 'uid_other', email: 'other.private@example.com', chatId: 3003, isGroup: false });
  setDoc('users/uid_owner/transactions/tx99', { assetType: 'stock', ticker: 'BBCA', type: 'buy', amount: 100, price: 8000, timestamp: '2026-01-01T00:00:00Z' });

  // 1. ATTACK: Non-owner group member & peer-linked user try ALL mutating/admin commands in linked group
  {
    const txCountBefore = [...store.keys()].filter(k => k.startsWith('users/uid_owner/transactions/')).length;
    const attackCmds = [
      '/setcash BCA 0',
      '/beli stock BBCA 10 8500',
      '/buy crypto BTC 1 65000',
      '/jual stock BBCA 1 9000',
      '/addcash BCA 999999',
      '/addgold digital 2 1500000',
      '/hapus stock BBCA',
      '/del_tx99',
      '/edit_tx99',
      '/edit tx99 5 9000',
      '/setname pwned',
      '/autopilot off',
      '/unlink'
    ];

    let uidCounter = 10000;
    for (const cmd of attackCmds) {
      // Attack by unlinked member 2002
      await handleUpdate({
        update_id: ++uidCounter,
        message: { chat: { id: -100555 }, from: { id: 2002, username: 'intruder' }, text: cmd }
      });
      // Attack by separately linked user 3003 (must NOT mutate uid_owner OR hijack group)
      await handleUpdate({
        update_id: ++uidCounter,
        message: { chat: { id: -100555 }, from: { id: 3003, username: 'other_user' }, text: cmd }
      });
    }

    // Anonymous channel_post mutation attack
    await handleUpdate({
      update_id: ++uidCounter,
      channel_post: { chat: { id: -100555 }, text: '/beli stock BBCA 1 9000' }
    });

    const txCountAfter = [...store.keys()].filter(k => k.startsWith('users/uid_owner/transactions/')).length;
    assert.strictEqual(txCountAfter, txCountBefore, 'Non-owner group members must NOT create transactions');
    assert(store.has('users/uid_owner/transactions/tx99'), 'Non-owner /del_tx99 must NOT delete tx99');
    assert(store.has('telegram_links/-100555'), 'Non-owner /unlink must NOT unlink group');
    assert(sentMessages.some(m => m.text.includes('Akses Ditolak')), 'Blocked group mutations must notify read-only policy');

    // Verify member CAN still read /porto & owner CAN still write
    const msgBeforeRead = sentMessages.length;
    await handleUpdate({
      update_id: ++uidCounter,
      message: { chat: { id: -100555 }, from: { id: 2002 }, text: '/porto' }
    });
    assert(sentMessages.slice(msgBeforeRead).some(m => m.text.includes('REKAP PORTOFOLIO') || m.text.includes('Portofolio') || m.text.includes('BBCA')), 'Group read monitoring (/porto) must keep working');

    console.log('✅ 1. Group Write RBAC Bypass & Channel Mutation attacks blocked cleanly; read-only group monitoring intact.');
  }

  // 2. ATTACK: Cross-tenant privacy leak via /status & inline button in group
  {
    const startIdx = sentMessages.length;
    await handleUpdate({
      update_id: 20001,
      message: { chat: { id: -100555 }, from: { id: 3003 }, text: '/status' }
    });
    await handleCallbackQuery({
      id: 'cb1',
      from: { id: 3003 },
      message: { chat: { id: -100555 } },
      data: 'cash'
    });
    const outputs = sentMessages.slice(startIdx).map(m => m.text).join('\n');
    assert(!outputs.includes('other.private@example.com'), 'Group /status & callbacks must NOT leak another member private email');
    assert(!outputs.includes('owner.secret@example.com'), 'Group /status & headers must mask raw owner email when no display name set');
    assert(outputs.includes('ow******@example.com'), 'Group /status must show masked owner identity');

    console.log('✅ 2. Cross-tenant /status & inline button email leak in groups fixed and verified.');
  }

  // 3. ATTACK: Webhook retry replay (duplicate update_id) must be idempotent
  {
    const txBefore = [...store.keys()].filter(k => k.startsWith('users/uid_owner/transactions/')).length;
    const replayUpdate = {
      update_id: 888555,
      message: { chat: { id: 1001 }, from: { id: 1001 }, text: '/beli stock TLKM 2 3500' }
    };
    await handleUpdate(replayUpdate);
    await handleUpdate(replayUpdate); // Replay same update_id
    const txAfter = [...store.keys()].filter(k => k.startsWith('users/uid_owner/transactions/')).length;
    assert.strictEqual(txAfter, txBefore + 1, 'Replayed update_id must produce at most 1 transaction document');
    assert(store.has('users/uid_owner/transactions/tg_888555'), 'Transaction ID must be deterministically keyed to update_id');

    console.log('✅ 3. Duplicate webhook update_id idempotency & deterministic txId verified.');
  }

  // 4. ATTACK: Atomic Multi-Broker /jual (zero partial commit on failure)
  {
    setDoc('users/uid_owner/transactions/buy_b1', { assetType: 'stock', ticker: 'ASII', market: 'IDX', type: 'buy', broker: 'IPOT', amount: 300, price: 5000, timestamp: '2026-01-02T00:00:00Z' });
    setDoc('users/uid_owner/transactions/buy_b2', { assetType: 'stock', ticker: 'ASII', market: 'IDX', type: 'buy', broker: 'STOCKBIT', amount: 300, price: 5000, timestamp: '2026-01-03T00:00:00Z' });

    const beforeFail = [...store.keys()].filter(k => k.startsWith('users/uid_owner/transactions/')).length;
    forceCommitError = true;
    await handleUpdate({
      update_id: 900101,
      message: { chat: { id: 1001 }, from: { id: 1001 }, text: '/jual stock ASII 5 5500' }
    });
    forceCommitError = false;
    assert.strictEqual([...store.keys()].filter(k => k.startsWith('users/uid_owner/transactions/')).length, beforeFail, 'Failed multi-broker batch sell must NOT commit partial rows');

    await handleUpdate({
      update_id: 900102,
      message: { chat: { id: 1001 }, from: { id: 1001 }, text: '/jual stock ASII 5 5500' }
    });
    assert(store.has('users/uid_owner/transactions/tg_900102_0'), 'First broker sell leg must commit atomically');
    assert(store.has('users/uid_owner/transactions/tg_900102_1'), 'Second broker sell leg must commit atomically');

    console.log('✅ 4. Atomic multi-broker /jual transaction commit & zero partial write verified.');
  }

  // 5. ATTACK: Link Code TOCTOU Race + Prior Code Supersede + @username Hijack + Stale fromId Unlink
  {
    // Disabled user blocked from generating code
    const dis = createMockReqRes('POST', { headers: { authorization: 'Bearer tok_disabled' } });
    await telegramLinkHandler(dis.req, dis.res);
    assert.strictEqual(dis.res.statusCode, 401, 'Disabled Firebase user must not generate Telegram link code');

    // Generate first code locked to @realowner
    const r1 = createMockReqRes('POST', { headers: { authorization: 'Bearer tok_owner' }, body: { telegramUsername: '@RealOwner' } });
    await telegramLinkHandler(r1.req, r1.res);
    assert.strictEqual(r1.res.statusCode, 200);
    const code1 = r1.res.body.code;

    // Generate second code -> supersedes code1!
    const r2 = createMockReqRes('POST', { headers: { authorization: 'Bearer tok_owner' }, body: { telegramUsername: '@RealOwner' } });
    await telegramLinkHandler(r2.req, r2.res);
    const code2 = r2.res.body.code;

    const trySuperseded = await linkAccount(-100888, 7777, code1, 'EvilUser', { rawFromUsername: 'realowner' });
    assert.strictEqual(trySuperseded.success, false, 'Superseded code must be rejected immediately');

    // Attacker copies @RealOwner into first_name while username is evil
    const trySpoofName = await linkAccount(-100888, 7777, code2, 'RealOwner', { rawFromUsername: 'evil' });
    assert.strictEqual(trySpoofName.success, false, 'Code bound to @realowner must reject mismatched @username even if first_name matches');

    // Generate open code and race two simultaneous claim attempts (TOCTOU)
    const r3 = createMockReqRes('POST', { headers: { authorization: 'Bearer tok_owner' }, body: {} });
    await telegramLinkHandler(r3.req, r3.res);
    const code3 = r3.res.body.code;

    const [raceA, raceB] = await Promise.all([
      linkAccount(-100888, 8888, code3, 'OwnerUser', { rawFromUsername: 'owneruser' }),
      linkAccount(-100777, 9999, code3, 'RacerUser', { rawFromUsername: 'raceruser' })
    ]);
    assert.strictEqual([raceA.success, raceB.success].filter(Boolean).length, 1, 'Concurrent /link race must allow ONLY 1 claimant via updateTime precondition');

    // Stale personal link 8888 created via group link; now call DELETE /api/telegram-link and verify 100% purge
    // Also artificially clear user telegramChatId to simulate drift before unlinking!
    const uOwner = store.get('users/uid_owner').data;
    setDoc('users/uid_owner', { ...uOwner, telegramChatId: null });
    const unl = createMockReqRes('DELETE', { headers: { authorization: 'Bearer tok_owner' } });
    await telegramLinkHandler(unl.req, unl.res);
    assert.strictEqual(unl.res.statusCode, 200);

    const remainingOwnerLinks = [...store.entries()].filter(([k, v]) => k.startsWith('telegram_links/') && v.data.uid === 'uid_owner');
    assert.strictEqual(remainingOwnerLinks.length, 0, 'Unlink must purge ALL telegram_links docs (group + personal fromId) for uid');

    console.log('✅ 5. Link code TOCTOU race, @username binding, code supersede, and complete Unlink revocation verified.');
  }

  // 6. ATTACK: Infinity / 1e999 / Garbage Numeric Overflow
  {
    assert.strictEqual(parseBotNumber('1e999'), null);
    assert.strictEqual(parseBotNumber('Infinity'), null);
    assert.strictEqual(parseBotNumber('-Infinity'), null);
    assert.strictEqual(parseBotNumber('1e15'), null);
    assert.strictEqual(parseBotNumber('100lol'), null);
    assert.strictEqual(parseBotNumber('-50'), null);
    assert.strictEqual(parseBotNumber('0', { allowZero: true }), 0);
    assert.strictEqual(parseBotNumber('0', { allowZero: false }), null);
    assert.strictEqual(normalizeNumberInput('1.500.000'), '1500000');

    setDoc('telegram_links/4004', { uid: 'uid_other', email: 'other.private@example.com', chatId: 4004, isGroup: false });
    const txCountBefore = [...store.keys()].filter(k => k.startsWith('users/uid_other/transactions/')).length;
    await handleUpdate({ update_id: 950001, message: { chat: { id: 4004 }, from: { id: 4004 }, text: '/beli stock BBCA 1e999 8500' } });
    await handleUpdate({ update_id: 950002, message: { chat: { id: 4004 }, from: { id: 4004 }, text: '/setcash BCA 1e999' } });
    await handleUpdate({ update_id: 950003, message: { chat: { id: 4004 }, from: { id: 4004 }, text: '/addgold digital Infinity 1500000' } });
    const txCountAfter = [...store.keys()].filter(k => k.startsWith('users/uid_other/transactions/')).length;
    assert.strictEqual(txCountAfter, txCountBefore, 'Infinity / 1e999 inputs must NEVER write transactions to Firestore');

    console.log('✅ 6. Infinity / 1e999 / astronomical numeric input attacks rejected cleanly.');
  }

  console.log('\n🎉 ALL ADVERSARIAL SECURITY & LOGIC ATTACK TESTS PASSED 100%!');
} finally {
  global.fetch = origFetch;
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
