import assert from 'assert';
// We need to import the handler. 
// Since it's a default export, we import it as 'handler'.
// Note: importing from pages/api in Node might fail if it uses Next.js specific polyfills that aren't present.
// However, the code looks pure JS (fetch, secureLogger).
// We might need to mock 'fs' or 'path' if they are used and cause issues, but they seem fine.
import handler from '../pages/api/prices.js';

// SETUP MOCKS
const originalFetch = global.fetch;
if (!process.env.NEXT_PUBLIC_FIREBASE_API_KEY) {
    process.env.NEXT_PUBLIC_FIREBASE_API_KEY = 'mock-firebase-api-key-for-unit-test';
}

console.log('\x1b[36m%s\x1b[0m', '🛡️  TEST: API Middleware & Auth (Mocked)');
console.log('==================================================');

// Mock Request/Response
class MockRes {
    constructor() {
        this.statusCode = 200;
        this.headers = {};
        this.body = null;
        this.finished = false;
    }

    setHeader(key, value) {
        this.headers[key.toLowerCase()] = value;
    }

    status(code) {
        this.statusCode = code;
        return this;
    }

    json(data) {
        this.body = data;
        this.finished = true;
        return this;
    }
}

async function runTests() {
    let passed = 0;
    let failed = 0;

    function assertStatus(name, res, expectedStatus) {
        if (res.statusCode === expectedStatus) {
            console.log(`\x1b[32m✅ PASS: ${name} (Status ${expectedStatus})\x1b[0m`);
            passed++;
        } else {
            console.log(`\x1b[31m❌ FAIL: ${name} - Expected ${expectedStatus}, Got ${res.statusCode}\x1b[0m`);
            if (res.body && res.body.message) console.log(`   Message: ${res.body.message}`);
            if (res.body && res.body.error) console.log(`   Error: ${res.body.error}`);
            failed++;
        }
    }

    // --- TEST 1: Unauthenticated Request (Should fail due to strict mode) ---
    {
        const req = {
            method: 'POST',
            headers: { 'content-length': '50', 'x-forwarded-for': '127.0.0.1' },
            body: { stocks: ['BBCA'] }
        };
        const res = new MockRes();

        // Mock fetch to ensure it doesn't try to look up empty token
        global.fetch = async () => ({ ok: false });

        await handler(req, res);
        assertStatus('No Auth Header', res, 401);
    }

    // --- TEST 2: Invalid Token (Should fail) ---
    {
        const req = {
            method: 'POST',
            headers: {
                'authorization': 'Bearer invalid_token',
                'content-length': '50',
                'x-forwarded-for': '127.0.0.1'
            },
            body: { stocks: ['BBCA'] }
        };
        const res = new MockRes();

        // Mock Identity Toolkit response as Error
        global.fetch = async (url) => {
            if (url.includes('identitytoolkit')) {
                return { ok: false, status: 400, json: async () => ({}) };
            }
            return { ok: false };
        };

        await handler(req, res);
        assertStatus('Invalid Token', res, 401);
    }

    // --- TEST 3: Valid Token (Should succeed) ---
    {
        const req = {
            method: 'POST',
            headers: {
                'authorization': 'Bearer valid_token',
                'content-length': '50',
                'x-forwarded-for': '127.0.0.2'
            },
            body: { stocks: ['BBCA'] }
        };
        const res = new MockRes();

        // 1. Mock Identity Toolkit Success
        // 2. Mock fetchStockPrices (via mocking fetch inside the lib, but we need to mock global.fetch carefully)

        global.fetch = async (url) => {
            // Auth Check
            if (url.includes('identitytoolkit')) {
                return {
                    ok: true,
                    json: async () => ({
                        users: [{ localId: 'user_123', email: 'test@example.com' }]
                    })
                };
            }
            // Logic Mocks (Google/Yahoo)
            if (url.includes('google') || url.includes('yahoo')) {
                return { ok: false }; // Let it fail gracefully or return empty, we just want 200 OK from API
            }
            return { ok: false };
        };

        await handler(req, res);
        assertStatus('Valid Token', res, 200);

        // Check Rate Limit Headers
        if (res.headers['x-ratelimit-limit'] && res.headers['x-ratelimit-remaining']) {
            console.log(`\x1b[32m✅ PASS: Rate Limit Headers Present (${res.headers['x-ratelimit-remaining']} remaining)\x1b[0m`);
            passed++;
        } else {
            console.log(`\x1b[31m❌ FAIL: Rate Limit Headers Missing\x1b[0m`);
            failed++;
        }
    }

    // --- TEST 4: Method Not Allowed ---
    {
        const req = { method: 'GET', headers: {} };
        const res = new MockRes();
        await handler(req, res);
        assertStatus('Method GET', res, 405);
    }

    // --- TEST 5: Security Helper & RateLimiter Bounded Memory ---
    {
        const { RateLimiter, secureErrorHandler, getClientIp } = await import('../lib/security.js');
        assert.strictEqual(getClientIp({ headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1' } }), '203.0.113.5');
        assert.strictEqual(getClientIp({ headers: {}, socket: { remoteAddress: '127.0.0.9' } }), '127.0.0.9');
        const safeHandled = secureErrorHandler.handle(null, 'test');
        assert.strictEqual(safeHandled.code, 'UNKNOWN_ERROR');
        assert.strictEqual(secureErrorHandler.isSensitiveError(null), false);
        const boundedLimiter = new RateLimiter(60000, 5, 1100);
        for (let i = 0; i < 1200; i++) boundedLimiter.isAllowed(`ip_${i}`);
        assert(boundedLimiter.requests.size <= 1100, `Expected <= 1100 keys, got ${boundedLimiter.requests.size}`);
        console.log('\x1b[32m✅ PASS: Security Helpers & Bounded RateLimiter\x1b[0m');
        passed++;
    }

    // --- TEST 6: Exchange Rate Single-Flight Coalescing ---
    {
        const { default: exchangeRateHandler } = await import('../pages/api/exchange-rate.js');
        let upstreamCalls = 0;
        global.fetch = async (url) => {
            if (url.includes('frankfurter.app')) {
                upstreamCalls++;
                await new Promise(r => setTimeout(r, 30));
                return { ok: true, json: async () => ({ rates: { IDR: 16250 } }) };
            }
            return { ok: false };
        };
        const r1 = new MockRes(), r2 = new MockRes(), r3 = new MockRes();
        await Promise.all([
            exchangeRateHandler({ method: 'GET', headers: { 'x-forwarded-for': '198.51.100.1' } }, r1),
            exchangeRateHandler({ method: 'GET', headers: { 'x-forwarded-for': '198.51.100.2' } }, r2),
            exchangeRateHandler({ method: 'GET', headers: { 'x-forwarded-for': '198.51.100.3' } }, r3),
        ]);
        assertStatus('Exchange Rate Coalesced Status', r1, 200);
        assert.strictEqual(r1.body?.rate, 16250);
        assert.strictEqual(r2.body?.rate, 16250);
        assert.strictEqual(r3.body?.rate, 16250);
        assert.strictEqual(upstreamCalls, 1, `Expected 1 upstream FX fetch, got ${upstreamCalls}`);
        console.log('\x1b[32m✅ PASS: Exchange Rate Single-Flight Coalescing (1 upstream fetch for 3 concurrent misses)\x1b[0m');
        passed++;
    }

    // --- TEST 7: Edge IP Priority, Failed-Auth 429 Throttling & Health Sanitization ---
    {
        const { getClientIp } = await import('../lib/security.js');
        assert.strictEqual(
            getClientIp({ headers: { 'x-real-ip': '198.51.100.77', 'x-forwarded-for': '8.8.8.8, 198.51.100.77' } }),
            '198.51.100.77',
            'getClientIp must prefer edge-verified x-real-ip over spoofed XFF'
        );

        const { default: telegramHandler } = await import('../pages/api/telegram.js');
        const prevNodeEnv = process.env.NODE_ENV;
        const prevWebhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
        try {
            process.env.NODE_ENV = 'production';
            process.env.TELEGRAM_WEBHOOK_SECRET = 'valid_webhook_secret_only';
            // Confirm POST /api/telegram fails with 401 first 10 attempts, then throttles with 429
            for (let i = 0; i < 10; i++) {
                const res = new MockRes();
                await telegramHandler({
                    method: 'POST',
                    headers: { 'x-real-ip': '203.0.113.99', 'x-telegram-bot-api-secret-token': 'wrong' },
                    body: {}
                }, res);
                assert.strictEqual(res.statusCode, 401, `Expected 401 on attempt ${i + 1}, got ${res.statusCode}`);
            }
            const throttledRes = new MockRes();
            await telegramHandler({
                method: 'POST',
                headers: { 'x-real-ip': '203.0.113.99', 'x-telegram-bot-api-secret-token': 'wrong' },
                body: {}
            }, throttledRes);
            assert.strictEqual(throttledRes.statusCode, 429, `Expected 429 on 11th failed auth attempt, got ${throttledRes.statusCode}`);

            // Role isolation: TELEGRAM_WEBHOOK_SECRET must NOT grant GET diagnostics access in production
            const roleIsolationRes = new MockRes();
            await telegramHandler({
                method: 'GET',
                headers: { 'x-real-ip': '203.0.113.100', host: 'portsyncro.arfan.biz.id', authorization: 'Bearer valid_webhook_secret_only' },
                query: {}
            }, roleIsolationRes);
            assert.strictEqual(roleIsolationRes.statusCode, 401, 'TELEGRAM_WEBHOOK_SECRET must not unlock GET /api/telegram in production');
            console.log('\x1b[32m✅ PASS: Edge IP Priority, Failed-Auth 429 Throttling & Secret Role Isolation\x1b[0m');
            passed++;
        } finally {
            process.env.NODE_ENV = prevNodeEnv;
            if (prevWebhookSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET;
            else process.env.TELEGRAM_WEBHOOK_SECRET = prevWebhookSecret;
        }
    }

    // --- TEST 8: Disabled Account, Array/Type Payload Attacks, Cron Spoofing, Webhook Flood Isolation & AES-GCM Tag Validation ---
    {
        const { encryptData, decryptData } = await import('../lib/encryption.js');
        const { validateCSRFToken, generateCSRFToken } = await import('../lib/csrf.js');
        const { validateInput, sanitizeInput } = await import('../lib/security.js');
        const { default: telegramHandler } = await import('../pages/api/telegram.js');
        const { default: cronHandler } = await import('../pages/api/telegram-daily.js');

        // 8a. Disabled user rejected on /api/prices
        global.fetch = async (url) => {
            if (url.includes('identitytoolkit')) {
                return { ok: true, json: async () => ({ users: [{ localId: 'disabled_u', disabled: true }] }) };
            }
            return { ok: false };
        };
        const resDisabled = new MockRes();
        await handler({
            method: 'POST',
            headers: { authorization: 'Bearer tok', 'x-real-ip': '203.0.113.150' },
            body: { stocks: ['BBCA'] }
        }, resDisabled);
        assertStatus('Disabled Firebase user rejected on /api/prices', resDisabled, 401);

        // 8b. Array body & non-boolean gold spoof rejected with 400
        global.fetch = async (url) => {
            if (url.includes('identitytoolkit')) {
                return { ok: true, json: async () => ({ users: [{ localId: 'valid_u', disabled: false }] }) };
            }
            return { ok: false };
        };
        const resArrBody = new MockRes();
        await handler({
            method: 'POST',
            headers: { authorization: 'Bearer tok', 'x-real-ip': '203.0.113.151' },
            body: ['BBCA']
        }, resArrBody);
        assertStatus('Array body rejected on /api/prices', resArrBody, 400);

        const resGoldSpoof = new MockRes();
        await handler({
            method: 'POST',
            headers: { authorization: 'Bearer tok', 'x-real-ip': '203.0.113.152' },
            body: { stocks: ['BBCA'], crypto: [], gold: 'true' }
        }, resGoldSpoof);
        assertStatus('Non-boolean gold type rejected on /api/prices', resGoldSpoof, 400);

        // 8c. Cron fails closed in production even with spoofed UA/header & missing CRON_SECRET
        const prevNodeEnv = process.env.NODE_ENV;
        const prevCronSecret = process.env.CRON_SECRET;
        const prevWebhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
        const prevBotToken = process.env.TELEGRAM_BOT_TOKEN;
        try {
            process.env.NODE_ENV = 'production';
            delete process.env.CRON_SECRET;
            const resSpoofCron = new MockRes();
            await cronHandler({
                method: 'GET',
                headers: { 'x-real-ip': '198.51.100.200', 'x-vercel-cron': '1', 'user-agent': 'vercel-cron/1.0' },
                query: {}
            }, resSpoofCron);
            assertStatus('Spoofed Vercel Cron fails closed without CRON_SECRET', resSpoofCron, 401);

            // 8d. Per-user-in-group webhook throttling & duplicate update_id isolation
            process.env.TELEGRAM_WEBHOOK_SECRET = 'sec_123';
            process.env.TELEGRAM_BOT_TOKEN = '123456:ABC_mock_bot_token';
            const sentCooldowns = [];
            global.fetch = async (url, opts = {}) => {
                if (url.includes('api.telegram.org')) {
                    const body = JSON.parse(opts.body || '{}');
                    if (url.endsWith('/sendMessage')) sentCooldowns.push(body);
                    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
                }
                return { ok: false, status: 404 };
            };

            // Flood user 222 in group -100777
            for (let i = 0; i < 11; i++) {
                const r = new MockRes();
                await telegramHandler({
                    method: 'POST',
                    headers: { 'x-telegram-bot-api-secret-token': 'sec_123', 'x-real-ip': '198.51.100.201' },
                    body: { update_id: 7000 + i, message: { chat: { id: -100777 }, from: { id: 222 }, text: '/start' } }
                }, r);
                if (i === 10) assert.strictEqual(r.body?.rateLimited, true, '11th request from noisy member must be rateLimited');
            }
            assert(sentCooldowns.some(m => m.text.includes('Terlalu banyak permintaan')), 'Rate-limited user must receive visible cooldown notice');

            // Member 333 in the SAME group must NOT be blocked
            const rOtherMember = new MockRes();
            await telegramHandler({
                method: 'POST',
                headers: { 'x-telegram-bot-api-secret-token': 'sec_123', 'x-real-ip': '198.51.100.201' },
                body: { update_id: 7100, message: { chat: { id: -100777 }, from: { id: 333 }, text: '/start' } }
            }, rOtherMember);
            assert.notStrictEqual(rOtherMember.body?.rateLimited, true, 'Other group member must not be DoSed by noisy user');

            // Duplicate update_id 7100 must be deduplicated
            const rDup = new MockRes();
            await telegramHandler({
                method: 'POST',
                headers: { 'x-telegram-bot-api-secret-token': 'sec_123', 'x-real-ip': '198.51.100.201' },
                body: { update_id: 7100, message: { chat: { id: -100777 }, from: { id: 333 }, text: '/start' } }
            }, rDup);
            assert.strictEqual(rDup.body?.deduplicated, true, 'Replayed update_id must be suppressed');
        } finally {
            process.env.NODE_ENV = prevNodeEnv;
            if (prevCronSecret === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prevCronSecret;
            if (prevWebhookSecret === undefined) delete process.env.TELEGRAM_WEBHOOK_SECRET; else process.env.TELEGRAM_WEBHOOK_SECRET = prevWebhookSecret;
            if (prevBotToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN; else process.env.TELEGRAM_BOT_TOKEN = prevBotToken;
        }

        // 8e. CSRF null-userId binding, AES-GCM short tag forgery & Infinity guard
        const anonCsrf = generateCSRFToken(null);
        const uidCsrf = generateCSRFToken('uid_owner');
        assert.strictEqual(validateCSRFToken(anonCsrf, 'uid_owner'), false, 'Anonymous CSRF token must NOT pass for authenticated uid');
        assert.strictEqual(validateCSRFToken(uidCsrf, null), false, 'User-bound CSRF token must NOT pass without userId');
        assert.strictEqual(validateCSRFToken(uidCsrf, 'uid_owner'), true);

        const prevEnc = process.env.ENCRYPTION_KEY;
        process.env.ENCRYPTION_KEY = '12345678901234567890123456789012';
        try {
            const ct = encryptData({ secret: 42 });
            assert.strictEqual(decryptData({ ...ct, authTag: ct.authTag.slice(0, 8) }), null, 'Truncated GCM authTag must fail authentication');
            assert.strictEqual(decryptData({ ...ct, algorithm: 'aes-256-cbc' }), null, 'Non-GCM algorithm claim must be rejected');
            assert.deepStrictEqual(decryptData(ct), { secret: 42 });
        } finally {
            if (prevEnc === undefined) delete process.env.ENCRYPTION_KEY; else process.env.ENCRYPTION_KEY = prevEnc;
        }

        assert.strictEqual(validateInput.amount(Infinity), false);
        assert.strictEqual(sanitizeInput.number('1e999'), 0);
        console.log('\x1b[32m✅ PASS: Disabled Account, Payload Type Checks, Cron Fail-Closed, Group Flood Isolation, CSRF, & GCM Tag Guards\x1b[0m');
        passed++;
    }

    // --- TEST 9: Cryptographic RS256 Firebase JWT Verification (Referrer-Restricted Browser Key Resilient) ---
    {
        const crypto = await import('crypto');
        const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
        });

        const signJwt = (headerObj, payloadObj) => {
            const h = Buffer.from(JSON.stringify(headerObj)).toString('base64url');
            const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
            const sig = crypto.createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey, 'base64url');
            return `${h}.${p}.${sig}`;
        };

        const prevProj = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
        process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'portfolio-94057';
        const now = Math.floor(Date.now() / 1000);
        const kid = `test-kid-${now}`;

        // Simulate production: identitytoolkit rejects server calls with 403 referrer blocked, while Google x509 certs endpoint succeeds
        global.fetch = async (url) => {
            if (url.includes('securetoken@system.gserviceaccount.com')) {
                return {
                    ok: true,
                    headers: { get: () => 'public, max-age=18000' },
                    json: async () => ({ [kid]: publicKey })
                };
            }
            if (url.includes('identitytoolkit')) {
                return {
                    ok: false,
                    status: 403,
                    json: async () => ({ error: { message: 'Requests from referer <empty> are blocked.' } })
                };
            }
            return { ok: false };
        };

        try {
            // 9a. Valid RS256 Firebase ID token succeeds even when browser API key returns 403
            const validJwt = signJwt(
                { alg: 'RS256', kid, typ: 'JWT' },
                { aud: 'portfolio-94057', iss: 'https://securetoken.google.com/portfolio-94057', sub: 'uid_rs256_valid', iat: now - 10, exp: now + 3600 }
            );
            const resValidJwt = new MockRes();
            await handler({
                method: 'POST',
                headers: { authorization: `Bearer ${validJwt}`, 'content-length': '50', 'x-real-ip': '198.51.100.210' },
                body: { stocks: ['BBCA'] }
            }, resValidJwt);
            assertStatus('Valid RS256 JWT accepted when browser API key is referrer-blocked', resValidJwt, 200);

            // 9b. Tampered RS256 JWT rejected with 401
            const parts = validJwt.split('.');
            const tamperedPayload = Buffer.from(JSON.stringify({
                aud: 'portfolio-94057', iss: 'https://securetoken.google.com/portfolio-94057', sub: 'uid_attacker', iat: now - 10, exp: now + 3600
            })).toString('base64url');
            const tamperedJwt = `${parts[0]}.${tamperedPayload}.${parts[2]}`;
            const resTampered = new MockRes();
            await handler({
                method: 'POST',
                headers: { authorization: `Bearer ${tamperedJwt}`, 'content-length': '50', 'x-real-ip': '198.51.100.211' },
                body: { stocks: ['BBCA'] }
            }, resTampered);
            assertStatus('Tampered RS256 JWT rejected with 401', resTampered, 401);

            // 9c. Expired RS256 JWT rejected with 401
            const expiredJwt = signJwt(
                { alg: 'RS256', kid, typ: 'JWT' },
                { aud: 'portfolio-94057', iss: 'https://securetoken.google.com/portfolio-94057', sub: 'uid_expired', iat: now - 7200, exp: now - 60 }
            );
            const resExpired = new MockRes();
            await handler({
                method: 'POST',
                headers: { authorization: `Bearer ${expiredJwt}`, 'content-length': '50', 'x-real-ip': '198.51.100.212' },
                body: { stocks: ['BBCA'] }
            }, resExpired);
            assertStatus('Expired RS256 JWT rejected with 401', resExpired, 401);

            // 9d. Wrong audience JWT rejected with 401
            const wrongAudJwt = signJwt(
                { alg: 'RS256', kid, typ: 'JWT' },
                { aud: 'other-firebase-project', iss: 'https://securetoken.google.com/other-firebase-project', sub: 'uid_other', iat: now - 10, exp: now + 3600 }
            );
            const resWrongAud = new MockRes();
            await handler({
                method: 'POST',
                headers: { authorization: `Bearer ${wrongAudJwt}`, 'content-length': '50', 'x-real-ip': '198.51.100.213' },
                body: { stocks: ['BBCA'] }
            }, resWrongAud);
            assertStatus('Wrong-project RS256 JWT rejected with 401', resWrongAud, 401);
        } finally {
            if (prevProj === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
            else process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = prevProj;
        }
    }

    // --- TEST 10: 7d Absolute, 12h Idle, HttpOnly; Secure; SameSite=Strict Cookie Rotation & Revocation ---
    {
        const crypto = await import('crypto');
        const { default: sessionHandler } = await import('../pages/api/auth/session.js');
        const { __resetServerSessionStoreForTests } = await import('../lib/serverSession.js');
        const { encryptData } = await import('../lib/encryption.js');
        const { SESSION_ABSOLUTE_LIFETIME_MS, SESSION_IDLE_TIMEOUT_MS, REFRESH_COOKIE_NAME } = await import('../lib/sessionPolicy.js');

        __resetServerSessionStoreForTests();

        const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
            modulusLength: 2048,
            publicKeyEncoding: { type: 'spki', format: 'pem' },
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
        });
        const signJwt = (headerObj, payloadObj) => {
            const h = Buffer.from(JSON.stringify(headerObj)).toString('base64url');
            const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
            const sig = crypto.createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey, 'base64url');
            return `${h}.${p}.${sig}`;
        };

        const prevProj = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
        const prevEnc = process.env.ENCRYPTION_KEY;
        const prevNodeEnv = process.env.NODE_ENV;
        const prevAdminEmail = process.env.FIREBASE_CLIENT_EMAIL;
        const prevAdminKey = process.env.FIREBASE_PRIVATE_KEY;
        const nowSec = Math.floor(Date.now() / 1000);
        const kid = `session-kid-${nowSec}`;

        process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'portfolio-94057';
        process.env.ENCRYPTION_KEY = '12345678901234567890123456789012';
        process.env.NODE_ENV = 'production';
        process.env.FIREBASE_CLIENT_EMAIL = 'session-test@portsyncro.invalid';
        process.env.FIREBASE_PRIVATE_KEY = privateKey;

        const firestoreDocs = new Map();
        let updateSequence = 0;
        const newUpdateTime = () => `2026-12-06T00:00:${String(++updateSequence).padStart(2, '0')}.000000Z`;
        global.fetch = async (url, options = {}) => {
            if (url.includes('securetoken@system.gserviceaccount.com')) {
                return {
                    ok: true,
                    headers: { get: () => 'public, max-age=18000' },
                    json: async () => ({ [kid]: publicKey })
                };
            }
            if (url.includes('oauth2.googleapis.com/token')) {
                return { ok: true, status: 200, json: async () => ({ access_token: 'session-test-admin-token', expires_in: 3600 }) };
            }
            if (url.includes(':runQuery')) {
                return { ok: true, status: 200, json: async () => [] };
            }
            const documentMatch = url.match(/\/documents\/(users|auth_sessions)\/([^?]+)/);
            if (documentMatch) {
                const [, collection, id] = documentMatch;
                const path = `${collection}/${decodeURIComponent(id)}`;
                if (options.method === 'PATCH') {
                    const requestUrl = new URL(url);
                    const previous = firestoreDocs.get(path);
                    if (requestUrl.searchParams.has('currentDocument.updateTime') && requestUrl.searchParams.get('currentDocument.updateTime') !== previous?.updateTime) {
                        return { ok: false, status: 412, text: async () => 'FAILED_PRECONDITION' };
                    }
                    const incomingFields = JSON.parse(options.body).fields || {};
                    firestoreDocs.set(path, {
                        fields: requestUrl.searchParams.has('updateMask.fieldPaths')
                            ? { ...(previous?.fields || {}), ...incomingFields }
                            : incomingFields,
                        updateTime: newUpdateTime()
                    });
                    return { ok: true, status: 200, json: async () => ({ updateTime: firestoreDocs.get(path).updateTime }) };
                }
                const document = firestoreDocs.get(path);
                if (!document) return { ok: false, status: 404, json: async () => ({}) };
                return { ok: true, status: 200, json: async () => document };
            }
            return { ok: false, status: 404, json: async () => ({}) };
        };

        try {
            const accessJwt = signJwt(
                { alg: 'RS256', kid, typ: 'JWT' },
                { aud: 'portfolio-94057', iss: 'https://securetoken.google.com/portfolio-94057', sub: 'uid_session_user', iat: nowSec - 5, exp: nowSec + 3600 }
            );

            // 10a. Missing CSRF custom header blocked with 403
            const resNoCsrf = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: { authorization: `Bearer ${accessJwt}`, host: 'portsyncro.arfan.biz.id', 'x-real-ip': '198.51.100.220' },
                body: { action: 'login' }
            }, resNoCsrf);
            assertStatus('Cookie login without X-Requested-With rejected with 403', resNoCsrf, 403);

            // 10b. Valid login issues HttpOnly; Secure; SameSite=Strict cookie with 7-day Max-Age=604800
            const resLogin = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: {
                    authorization: `Bearer ${accessJwt}`,
                    'x-requested-with': 'PortSyncro',
                    origin: 'https://portsyncro.arfan.biz.id',
                    host: 'portsyncro.arfan.biz.id',
                    'x-real-ip': '198.51.100.220'
                },
                body: { action: 'login' }
            }, resLogin);
            assertStatus('Session login sets rotated HttpOnly cookie', resLogin, 200);
            const rawSetCookie1 = String(resLogin.headers['set-cookie'] || '');
            assert(rawSetCookie1.includes(`${REFRESH_COOKIE_NAME}=`), 'Must set portsyncro_refresh cookie');
            assert(rawSetCookie1.includes('HttpOnly'), 'Cookie must be HttpOnly');
            assert(rawSetCookie1.includes('Secure'), 'Cookie must be Secure in production');
            assert(rawSetCookie1.includes('SameSite=Strict'), 'Cookie must enforce SameSite=Strict');
            assert(rawSetCookie1.includes('Max-Age=604800'), 'Cookie Max-Age must be 7 days (604800s)');
            const cookieVal1 = rawSetCookie1.split(';')[0];

            // 10c. Refresh rotates cookie (gen=2) while preserving 7d absolute expiresAt ceiling
            const resRotate = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: {
                    cookie: cookieVal1,
                    'x-requested-with': 'PortSyncro',
                    host: 'portsyncro.arfan.biz.id',
                    'x-real-ip': '198.51.100.220'
                },
                body: { action: 'refresh' }
            }, resRotate);
            assertStatus('Refresh rotates HttpOnly refresh cookie', resRotate, 200);
            assert.strictEqual(resRotate.body?.gen, 2);
            assert.strictEqual(resRotate.body?.expiresAt, resLogin.body?.expiresAt, 'Absolute 7d expiresAt must not slide on refresh');
            const cookieVal2 = String(resRotate.headers['set-cookie'] || '').split(';')[0];
            assert.notStrictEqual(cookieVal2, cookieVal1, 'Rotated cookie value must change on every use');

            // 10d. Replaying stale cookieVal1 triggers TOKEN_REUSE_DETECTED and revokes entire session family (blocking cookieVal2 too)
            const resReplay = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: { cookie: cookieVal1, 'x-requested-with': 'PortSyncro', 'x-real-ip': '198.51.100.220' },
                body: { action: 'refresh' }
            }, resReplay);
            assertStatus('Replaying rotated refresh token rejected with 401', resReplay, 401);
            assert.strictEqual(resReplay.body?.error, 'TOKEN_REUSE_DETECTED');

            const resFamilyDead = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: { cookie: cookieVal2, 'x-requested-with': 'PortSyncro', 'x-real-ip': '198.51.100.220' },
                body: { action: 'refresh' }
            }, resFamilyDead);
            assertStatus('Compromised session family cookie2 rejected after reuse detection', resFamilyDead, 401);

            // 10e. 7-day absolute expiration & 12-hour idle expiration checks
            const nowMs = Date.now();
            const encodeRawCookie = (obj) => `${REFRESH_COOKIE_NAME}=${Buffer.from(JSON.stringify(encryptData(obj)), 'utf8').toString('base64url')}`;

            const expiredAbsCookie = encodeRawCookie({
                v: 1, uid: 'uid_session_user', sid: 'sid_abs_old', jti: 'jti_abs_1', gen: 1,
                iat: nowMs - 1000 - SESSION_ABSOLUTE_LIFETIME_MS,
                exp: nowMs - 1000,
                lastActiveAt: nowMs - 1000
            });
            const resAbsExp = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: { cookie: expiredAbsCookie, 'x-requested-with': 'PortSyncro', 'x-real-ip': '198.51.100.221' },
                body: { action: 'refresh' }
            }, resAbsExp);
            assertStatus('Expired >7d session rejected with 401', resAbsExp, 401);
            assert.strictEqual(resAbsExp.body?.error, 'ABSOLUTE_EXPIRED');

            const expiredIdleCookie = encodeRawCookie({
                v: 1, uid: 'uid_session_user', sid: 'sid_idle_old', jti: 'jti_idle_1', gen: 1,
                iat: nowMs - SESSION_IDLE_TIMEOUT_MS - 120000,
                exp: nowMs + 86400000,
                lastActiveAt: nowMs - SESSION_IDLE_TIMEOUT_MS - 60000
            });
            const resIdleExp = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: { cookie: expiredIdleCookie, 'x-requested-with': 'PortSyncro', 'x-real-ip': '198.51.100.222' },
                body: { action: 'refresh' }
            }, resIdleExp);
            assertStatus('Idle >12h session rejected with 401', resIdleExp, 401);
            assert.strictEqual(resIdleExp.body?.error, 'IDLE_EXPIRED');

            // 10f. Instant logout & revoke-all block existing access JWTs even without cookies
            const resLogin2 = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: { authorization: `Bearer ${accessJwt}`, 'x-requested-with': 'PortSyncro', 'x-real-ip': '198.51.100.223' },
                body: { action: 'login' }
            }, resLogin2);
            const activeCookie = String(resLogin2.headers['set-cookie'] || '').split(';')[0];

            const resRevokeAll = new MockRes();
            await sessionHandler({
                method: 'POST',
                headers: { authorization: `Bearer ${accessJwt}`, cookie: activeCookie, 'x-requested-with': 'PortSyncro', 'x-real-ip': '198.51.100.223' },
                body: { action: 'revoke-all' }
            }, resRevokeAll);
            assertStatus('revoke-all succeeds and clears cookie', resRevokeAll, 200);
            assert(String(resRevokeAll.headers['set-cookie'] || '').includes('Max-Age=0'), 'revoke-all must expire cookie immediately');

            const resPostRevokeApi = new MockRes();
            await handler({
                method: 'POST',
                headers: { authorization: `Bearer ${accessJwt}`, 'content-length': '50', 'x-real-ip': '198.51.100.224' },
                body: { stocks: ['BBCA'] }
            }, resPostRevokeApi);
            assertStatus('Short-lived access JWT issued before revoke-all rejected immediately with 401', resPostRevokeApi, 401);

            console.log('\x1b[32m✅ PASS: 7d Absolute, 12h Idle, HttpOnly;Secure;SameSite=Strict Rotation, Reuse Detection & Revoke-All Verified\x1b[0m');
            passed++;
        } finally {
            __resetServerSessionStoreForTests();
            process.env.NODE_ENV = prevNodeEnv;
            if (prevProj === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
            else process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = prevProj;
            if (prevEnc === undefined) delete process.env.ENCRYPTION_KEY;
            else process.env.ENCRYPTION_KEY = prevEnc;
            if (prevAdminEmail === undefined) delete process.env.FIREBASE_CLIENT_EMAIL;
            else process.env.FIREBASE_CLIENT_EMAIL = prevAdminEmail;
            if (prevAdminKey === undefined) delete process.env.FIREBASE_PRIVATE_KEY;
            else process.env.FIREBASE_PRIVATE_KEY = prevAdminKey;
        }
    }

    // --- TEST 11: Prototype Pollution, Constant-Time Compare, Log Redaction, Backup Sanitization & Proxy Headers ---
    {
        const { timingSafeCompare, redactSensitiveText, sanitizeInput, sessionSecurity, RateLimiter } = await import('../lib/security.js');
        const { isSafeFirestoreDocId, sanitizeRestoredTransaction } = await import('../lib/utils.js');
        const fs = await import('fs');

        // 11a. Constant-time comparison without length early exit
        assert.strictEqual(timingSafeCompare('secret-abc-123', 'secret-abc-123'), true);
        assert.strictEqual(timingSafeCompare('secret-abc-123', 'secret-abc-124'), false);
        assert.strictEqual(timingSafeCompare('short', 'longerSecretValue'), false);
        assert.strictEqual(timingSafeCompare(null, 'str'), false);

        // 11b. Log redaction covers Bearer JWT, Cookie, query secret, and JSON keys
        const redactedAuth = redactSensitiveText('Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig failed');
        assert(!redactedAuth.includes('eyJhbGciOi'), 'Authorization Bearer JWT must be redacted');
        assert(redactedAuth.includes('Authorization: [REDACTED]'));
        const redactedStandaloneBearer = redactSensitiveText('token rejected: Bearer eyJhbGciOiJSUzI1NiJ9.abc.def');
        assert(!redactedStandaloneBearer.includes('eyJhbGciOi'));
        assert(redactedStandaloneBearer.includes('Bearer [REDACTED]'));
        const redactedUrl = redactSensitiveText('GET /api/telegram-daily?secret=topsecret123&force=true');
        assert(!redactedUrl.includes('topsecret123'), 'URL query secret must be redacted');
        const redactedCookie = redactSensitiveText('Cookie: portsyncro_refresh=rawvalue123; Path=/');
        assert(!redactedCookie.includes('rawvalue123'), 'Cookie header must be redacted');

        // 11c. sanitizeInput.object & sessionSecurity.sanitizeUserData prototype & scheme guards
        const maliciousObj = JSON.parse('{"name":"<script>ok</script>","__proto__":{"polluted":true},"nested":{"constructor":{"bad":1}}}');
        const cleanedObj = sanitizeInput.object(maliciousObj);
        assert.strictEqual(cleanedObj.name, 'scriptok/script');
        assert.strictEqual(({}).polluted, undefined, 'sanitizeInput.object must not pollute Object.prototype');
        assert(!Object.prototype.hasOwnProperty.call(cleanedObj, '__proto__'));

        const cleanUser = sessionSecurity.sanitizeUserData({
            uid: 'u1',
            email: 'u1@example.com',
            emailVerified: true,
            photoURL: 'javascript:alert(1)'
        });
        assert.strictEqual(cleanUser.photoURL, null, 'javascript: photoURL must be stripped');
        const validUser = sessionSecurity.sanitizeUserData({
            uid: 'u2',
            email: 'u2@example.com',
            emailVerified: true,
            photoURL: 'https://lh3.googleusercontent.com/avatar.png'
        });
        assert.strictEqual(validUser.photoURL, 'https://lh3.googleusercontent.com/avatar.png');

        // 11d. RateLimiter respects custom maxKeys < 1000
        const smallLimiter = new RateLimiter(60000, 5, 3);
        smallLimiter.isAllowed('ip1');
        smallLimiter.isAllowed('ip2');
        smallLimiter.isAllowed('ip3');
        smallLimiter.isAllowed('ip4');
        assert(smallLimiter.requests.size <= 3, 'RateLimiter must enforce custom maxKeys bound');

        // 11e. Backup transaction sanitization (path traversal docId, invalid date, uid pinning, Infinity bounds)
        assert.strictEqual(isSafeFirestoreDocId('tx_123-abc'), true);
        assert.strictEqual(isSafeFirestoreDocId('../users/victim/transactions/tx1'), false);
        assert.strictEqual(isSafeFirestoreDocId('sub/path'), false);

        const maliciousTx = JSON.parse('{"id":"../evil/doc","type":"buy","assetType":"stock","ticker":"bbca","amount":100,"price":9000,"userId":"spoofed_victim","timestamp":"not-a-valid-date","__proto__":{"pwn":true}}');
        const restored = sanitizeRestoredTransaction(maliciousTx, 'real_owner_uid');
        assert(restored, 'Valid base fields should sanitize cleanly');
        assert.strictEqual(restored.safeDocId, null, 'Traversal docId must be nulled out');
        assert.strictEqual(restored.record.userId, 'real_owner_uid', 'Restored tx must bind ownership to current uid');
        assert.strictEqual(restored.record.ticker, 'BBCA');
        assert(Number.isFinite(new Date(restored.isoTimestamp).getTime()), 'Invalid timestamp must normalize safely');
        assert.strictEqual(({}).pwn, undefined);

        const extremeTx = sanitizeRestoredTransaction({ type: 'buy', assetType: 'crypto', symbol: 'BTC', amount: 1e30, price: 50000 }, 'u1');
        assert.strictEqual(extremeTx, null, 'Out-of-bounds restored tx amount must be rejected');

        // 11f. Proxy cross-origin header hardening
        const proxySource = fs.readFileSync('proxy.js', 'utf8');
        assert(proxySource.includes('Cross-Origin-Resource-Policy'), 'proxy.js must set Cross-Origin-Resource-Policy');
        assert(proxySource.includes('Cross-Origin-Opener-Policy'), 'proxy.js must set Cross-Origin-Opener-Policy');
        assert(proxySource.includes("isForeignOriginRequest(request)"), 'proxy.js must block foreign CORS OPTIONS preflights on /api/*');

        console.log('\x1b[32m✅ PASS: Prototype Pollution, Constant-Time Compare, Log Redaction, Backup Sanitization & Proxy Headers Verified\x1b[0m');
        passed++;
    }

    // --- REPORT ---
    global.fetch = originalFetch;
    console.log('\n==================================================');
    if (failed === 0) {
        console.log(`\x1b[32m🎉 ALL ${passed} MIDDLEWARE TESTS PASSED\x1b[0m`);
        process.exit(0);
    } else {
        console.log(`\x1b[31m💀 ${failed} TESTS FAILED\x1b[0m`);
        process.exit(1);
    }
}

runTests().catch(err => {
    console.error('FATAL ERROR:', err);
    process.exit(1);
});
