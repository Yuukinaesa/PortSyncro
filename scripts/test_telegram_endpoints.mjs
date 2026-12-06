// scripts/test_telegram_endpoints.mjs
// Automated verification for Telegram Bot Webhook, Cron Scheduler, and Self-Healing Endpoints

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { portoRecap } from '../lib/telegramFormatter.js';

console.log('🤖 RUNNING TELEGRAM BOT & CRON ENDPOINT TESTS...\n');

// 1. Verify pages/api/telegram.js
{
  const filePath = path.resolve('pages/api/telegram.js');
  assert(fs.existsSync(filePath), 'pages/api/telegram.js must exist');
  const content = fs.readFileSync(filePath, 'utf8');

  // Verify GET diagnostics and 1-click setup
  assert(content.includes("req.method === 'GET'"), 'telegram.js must support GET requests');
  assert(content.includes('req.query.setup ==='), 'telegram.js must support 1-click ?setup=true webhook registration');
  assert(content.includes('setWebhook'), 'telegram.js must call Telegram setWebhook during setup');
  assert(content.includes('setMyCommands'), 'telegram.js must register bot commands during setup');
  assert(content.includes('getWebhookInfo'), 'telegram.js must query getWebhookInfo for diagnostics');

  // Verify permissive security (no 500 when TELEGRAM_WEBHOOK_SECRET is not set)
  assert(!content.includes("isProduction && !webhookSecret) {\n    secureLogger.error('[Telegram Webhook] TELEGRAM_WEBHOOK_SECRET not set in production');\n    return res.status(500)"), 'Must not return 500 when secret is not configured');

  // Verify host header pinning, secret enforcement on GET diagnostics/setup, & strict POST webhook secret check
  assert(!content.includes('else if (rawHost.endsWith(\'.vercel.app\'))'), 'Must not trust arbitrary .vercel.app Host header for production setWebhook');
  assert(content.includes('timingSafeCompare(querySecret, adminSecret)'), 'Setup endpoint must validate admin/cron secret in production');
  assert(content.includes('isProduction && !hasValidSecret'), 'GET /api/telegram diagnostics must require auth secret in production');
  assert(content.includes('isProduction && !webhookSecret') && content.includes('timingSafeCompare(requestSecret, webhookSecret)'), 'POST /api/telegram must fail closed on missing/invalid secret token in production');
  assert(content.includes('authFailureLimiter.isBlocked(clientIp)'), 'telegram.js must throttle repeated failed authentication attempts');
  assert(!content.includes('Proceeding in permissive mode'), 'POST /api/telegram must reject missing secret token when TELEGRAM_WEBHOOK_SECRET is configured');
  assert(content.includes("error?.code === 'TELEGRAM_UPDATE_CLAIM_UNAVAILABLE'") && content.includes('res.status(503)'), 'telegram.js must ask Telegram to retry when the durable update claim is unavailable');

  console.log('✅ 1. pages/api/telegram.js GET diagnostics, security pinning, and 1-click setup verified.');
}

// 2. Verify pages/api/telegram-daily.js & minimal /api/health & proxy %2f guard
{
  const filePath = path.resolve('pages/api/telegram-daily.js');
  assert(fs.existsSync(filePath), 'pages/api/telegram-daily.js must exist');
  const content = fs.readFileSync(filePath, 'utf8');

  // Verify Vercel Cron header detection & forceSend secret guard
  assert(content.includes("req.headers['x-vercel-cron'] === '1'"), 'telegram-daily.js must support x-vercel-cron header');
  assert(content.includes("req.headers['user-agent']?.includes('vercel-cron')"), 'telegram-daily.js must support vercel-cron user agent');
  assert(content.includes("req.query.force === 'true'"), 'telegram-daily.js must support force send query parameter');
  assert(content.includes('isProduction && !hasSecretAuth'), 'telegram-daily.js must require secret for forceSend in production');
  assert(content.includes('cronAuthFailureLimiter.isBlocked(clientIp)'), 'telegram-daily.js must rate-limit failed auth probes');
  assert(content.includes("isProduction ? '' : process.env.TELEGRAM_WEBHOOK_SECRET"), 'telegram-daily.js must isolate CRON_SECRET from TELEGRAM_WEBHOOK_SECRET in production');
  assert(content.includes('sendDailyReports({ forceSend })'), 'telegram-daily.js must pass forceSend to sendDailyReports');

  const healthContent = fs.readFileSync(path.resolve('pages/api/health.js'), 'utf8');
  assert(!healthContent.includes('process.uptime') && !healthContent.includes('NODE_ENV') && !healthContent.includes('version:'), '/api/health must not expose uptime, environment, or version metadata');
  const proxyContent = fs.readFileSync(path.resolve('proxy.js'), 'utf8');
  assert(proxyContent.includes('/%2f|%5c/i'), 'proxy.js must reject encoded slash/backslash path separators with 400');

  console.log('✅ 2. pages/api/telegram-daily.js Vercel Cron detection, role isolation, minimal /api/health & proxy path guard verified.');
}

  // 2b. Verify pages/api/telegram-link.js unlink cleanup
{
  const content = fs.readFileSync(path.resolve('pages/api/telegram-link.js'), 'utf8');
  assert(content.includes("firestoreDelete('telegram_autopilot'"), 'telegram-link.js handleUnlink must delete telegram_autopilot');
  assert(content.includes('encodeURIComponent(docId)'), 'telegram-link.js must URL-encode Firestore document IDs');
  const csrfContent = fs.readFileSync(path.resolve('lib/csrf.js'), 'utf8');
  assert(csrfContent.includes('MAX_CSRF_TOKENS'), 'lib/csrf.js must enforce bounded token storage');
  const tgLinkUi = fs.readFileSync(path.resolve('components/TelegramLink.js'), 'utf8');
  assert(!tgLinkUi.includes('confirm(t('), 'components/TelegramLink.js must use non-blocking inline confirmation instead of native confirm()');
  assert(tgLinkUi.includes('onSnapshot'), 'components/TelegramLink.js must attach Firestore onSnapshot listener for real-time link status');
  assert(tgLinkUi.includes('visibilitychange') && tgLinkUi.includes('setInterval'), 'components/TelegramLink.js must support visibility/focus re-sync and active code polling fallback');
  console.log('✅ 2b. pages/api/telegram-link.js autopilot cleanup, URI encoding, bounded CSRF, and inline unlink confirm verified.');
}

// 3. Verify lib/telegramBot.js enhancements
{
  const filePath = path.resolve('lib/telegramBot.js');
  assert(fs.existsSync(filePath), 'lib/telegramBot.js must exist');
  const content = fs.readFileSync(filePath, 'utf8');

  // Verify getTelegramApi dynamic resolution
  assert(content.includes('export function getTelegramApi()'), 'telegramBot.js must export dynamic getTelegramApi()');

  // Verify sendMessage entity parse error auto-recovery
  assert(content.includes('retrying sendMessage without parse_mode') || content.includes('Retrying sendMessage as plain text'), 'sendMessage must have auto-retry without parse_mode on parse error');

  // Verify linkAccount auto-enables autopilot
  assert(content.includes("adminDb.collection('telegram_autopilot').doc(uid).set"), 'linkAccount must auto-enable telegram_autopilot');

  // Verify sendDailyReports supports options.forceSend
  assert(content.includes('export async function sendDailyReports(options = {})'), 'sendDailyReports must accept options parameter');
  assert(content.includes('forceSend = options.forceSend === true'), 'sendDailyReports must parse options.forceSend');

  // Verify English + Indonesian command aliases & case-preserving txId extraction
  assert(content.includes("case '/buy':"), 'telegramBot.js must support /buy alias');
  assert(content.includes("case '/sell':"), 'telegramBot.js must support /sell alias');
  assert(content.includes("case '/price':"), 'telegramBot.js must support /price alias');
  assert(content.includes("case '/history':"), 'telegramBot.js must support /history alias');
  assert(content.includes('rawCommandPart.slice(5)'), 'telegramBot.js must preserve case-sensitive txId in /del_');

  // Verify multi-target Dual-Mode autopilot delivery & plain-text /porto recap (no HTML tag leaks)
  assert(content.includes('user.telegramLinkedGroups') && content.includes('targetChats'), 'sendDailyReports must deliver to private chat AND linked groups/channels');
  assert(content.includes('isCanonical = doc.id === docUid'), 'sendDailyReports must prefer canonical doc.id === uid over legacy chatId-keyed autopilot docs');
  assert(content.includes('await sendAuthMessage(chatId, uid, recapText, { parseMode: false })'), 'handlePorto must send plain-text recap with parseMode: false');
  assert(content.includes('normalizeNumberInput('), 'telegramBot.js must normalize locale numbers in buy/sell/edit commands');

  console.log('✅ 3. lib/telegramBot.js dynamic API, auto-retry, aliases, txId casing, Dual-Mode group autopilot, and plain-text recap verified.');
}

// 4. Verify vercel.json cron entry
{
  const filePath = path.resolve('vercel.json');
  assert(fs.existsSync(filePath), 'vercel.json must exist');
  const content = fs.readFileSync(filePath, 'utf8');
  const config = JSON.parse(content);

  assert(Array.isArray(config.crons), 'vercel.json must have crons array');
  const dailyCron = config.crons.find(c => c.path === '/api/telegram-daily');
  assert(dailyCron, 'vercel.json must have cron for /api/telegram-daily');
  assert.strictEqual(dailyCron.schedule, '0 17 * * *', 'Cron schedule must be at 17:00 UTC (00:00 WIB)');

  console.log('✅ 4. vercel.json cron configuration verified.');
}

// 5. Verify zero hardcoded dummy exchange rates in runtime source files
{
  const sourceFiles = [
    'lib/telegramBot.js',
    'lib/fetchExchangeRate.js',
    'pages/index.js',
    'pages/reports.js',
    'pages/api/exchange-rate.js',
    'components/Portfolio.js',
    'components/AssetAllocationModal.js'
  ];

  const dummyRatePattern = /\b(14000|16000|16500)\b/;
  for (const relPath of sourceFiles) {
    const content = fs.readFileSync(path.resolve(relPath), 'utf8');
    assert(!dummyRatePattern.test(content), `${relPath} must not contain hardcoded dummy exchange rate fallbacks`);
    assert(!content.includes('exchangeRate || 1'), `${relPath} must not contain (exchangeRate || 1) fake currency multiplier`);
  }
  assert(!fs.readFileSync(path.resolve('lib/telegramFormatter.js'), 'utf8').includes('exchangeRate || 1'), 'lib/telegramFormatter.js must not contain (exchangeRate || 1)');

  console.log('✅ 5. Zero hardcoded dummy exchange rates or (exchangeRate || 1) multipliers verified.');
}

// 6. Verify portoRecap runtime output (plain text without &amp;/<b>, and dust cost % guard)
{
  const recap = portoRecap(
    {
      stocks: [{ type: 'stock', ticker: 'SPY', lots: 1, market: 'US', broker: 'S&P Desk', avgPrice: 500, currentPrice: 550, portoIDR: 8800000, gain: 50, gainPercentage: 10 }],
      crypto: [{ assetType: 'crypto', symbol: 'BTC', exchange: 'Tokokripto', amount: 0.00240025, avgPrice: 0.000073, currentPrice: 58342, portoIDR: 2573188, gain: 140.03 }],
      gold: [],
      cash: [{ ticker: 'BANK & WALLET', amount: 1000000 }]
    },
    18375,
    {}
  );

  assert(recap.includes('S&P Desk') && !recap.includes('&amp;'), 'portoRecap must output plain text without HTML entities like &amp;');
  assert(!recap.includes('<b>'), 'portoRecap must not emit raw <b> HTML tags');
  assert(!recap.includes('79850920'), 'portoRecap must suppress distorted multi-billion % spikes from sub-unit dust cost basis');
  console.log('✅ 6. portoRecap runtime formatting (plain text + dust % guard) verified.');
}

console.log('\n🎉 ALL TELEGRAM BOT & CRON TESTS PASSED 100%!');
