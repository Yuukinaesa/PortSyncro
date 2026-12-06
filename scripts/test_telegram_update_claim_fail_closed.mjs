import assert from 'node:assert/strict';

process.env.NODE_ENV = 'production';
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'portsyncro-telegram-claim-test';
process.env.FIREBASE_CLIENT_EMAIL = 'telegram-claim-test@portsyncro.invalid';
process.env.FIREBASE_PRIVATE_KEY = 'not-a-pem-key';

const { claimTelegramUpdate } = await import('../lib/telegramBot.js');

await assert.rejects(
  () => claimTelegramUpdate({ message: { chat: { id: 42 } } }),
  error => error?.code === 'TELEGRAM_UPDATE_CLAIM_UNAVAILABLE',
  'production must reject updates that cannot be assigned a durable Telegram update_id'
);

await assert.rejects(
  () => claimTelegramUpdate({ update_id: 9_991_001, message: { chat: { id: 42 } } }),
  error => error?.code === 'TELEGRAM_UPDATE_CLAIM_UNAVAILABLE',
  'production must reject a Telegram update when its durable Firestore claim cannot be created'
);

delete process.env.FIREBASE_CLIENT_EMAIL;
delete process.env.FIREBASE_PRIVATE_KEY;

await assert.rejects(
  () => claimTelegramUpdate({ update_id: 9_991_002, message: { chat: { id: 42 } } }),
  error => error?.code === 'TELEGRAM_UPDATE_CLAIM_UNAVAILABLE',
  'production must reject a Telegram update when Firestore credentials are missing'
);

process.env.FIREBASE_CLIENT_EMAIL = 'telegram-claim-test@portsyncro.invalid';
process.env.FIREBASE_PRIVATE_KEY = 'not-a-pem-key';
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_WEBHOOK_SECRET = 'test-webhook-secret';
const { default: telegramHandler } = await import('../pages/api/telegram.js');
const response = {
  headers: {},
  statusCode: 200,
  setHeader(name, value) { this.headers[name] = value; },
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; }
};
await telegramHandler({
  method: 'POST',
  headers: {
    host: 'portsyncro.arfan.biz.id',
    'x-forwarded-for': '192.0.2.25',
    'x-telegram-bot-api-secret-token': 'test-webhook-secret'
  },
  query: {},
  body: { update_id: 9_991_003, message: { chat: { id: 42 }, from: { id: 42 }, text: '/help' } }
}, response);
assert.equal(response.statusCode, 503, 'the webhook must ask Telegram to retry when the durable claim is unavailable');
assert.equal(response.headers['Retry-After'], '5', 'the webhook must include a short retry delay');

console.log('Production Telegram update claims fail closed and the webhook returns a retryable 503.');
