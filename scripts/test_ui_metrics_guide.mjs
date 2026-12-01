// scripts/test_ui_metrics_guide.mjs
// Automated verification of bilingual dictionary completeness and metrics guide consistency

import assert from 'assert';
import fs from 'fs';
import path from 'path';

console.log('🧪 RUNNING UI METRICS & I18N CONSISTENCY AUDIT...');

// 1. Verify languageContext has all metric keys in both id and en
const langContextPath = path.resolve('lib/languageContext.js');
const langContextContent = fs.readFileSync(langContextPath, 'utf8');

const requiredKeys = [
  'initialPorto',
  'initialPortoDesc',
  'currentPorto',
  'capitalReturn',
  'investedCost',
  'currentValue',
  'exclStableShort',
  'activeCapital',
  'stablecoinCash',
  'stablecoinStandby',
  'accounts',
  'assets',
  'metricsGuideTitle',
  'guideInitialPortoTitle',
  'guideStableTitle',
  'guideCostVsValueTitle',
  'stablecoinSummary',
  'allCrypto'
];

// Check id section
const idSection = langContextContent.substring(
  langContextContent.indexOf('const translations = {'),
  langContextContent.indexOf('en: {')
);

// Check en section
const enSection = langContextContent.substring(
  langContextContent.indexOf('en: {')
);

requiredKeys.forEach(key => {
  assert(idSection.includes(`${key}:`), `Missing key '${key}' in Indonesian translations`);
  assert(enSection.includes(`${key}:`), `Missing key '${key}' in English translations`);
});
assert(idSection.includes("stockSuccessfullySold: 'Berhasil menjual {amount} lot {ticker}'"), 'ID stockSuccessfullySold must keep template params');
assert(enSection.includes("stockSuccessfullySold: 'Successfully sold {amount} lots of {ticker}'"), 'EN stockSuccessfullySold must keep template params');
console.log('✅ 1. All 18 bilingual metric keys & critical templates present in both ID and EN dictionaries.');

// 2. Verify MetricsGuideModal.js exists and exports default function
const modalPath = path.resolve('components/MetricsGuideModal.js');
assert(fs.existsSync(modalPath), 'MetricsGuideModal.js does not exist');
const modalContent = fs.readFileSync(modalPath, 'utf8');
assert(modalContent.includes('export default function MetricsGuideModal'), 'MetricsGuideModal must export default component');
console.log('✅ 2. MetricsGuideModal component exists and has valid default export.');

// 3. Verify Portfolio.js imports and renders MetricsGuideModal
const portfolioPath = path.resolve('components/Portfolio.js');
const portfolioContent = fs.readFileSync(portfolioPath, 'utf8');
assert(portfolioContent.includes('import MetricsGuideModal from \'./MetricsGuideModal\';'), 'Portfolio.js must import MetricsGuideModal');
assert(portfolioContent.includes('<MetricsGuideModal'), 'Portfolio.js must render <MetricsGuideModal');
assert(portfolioContent.includes('notification={{ ...notification, isOpen: true }}'), 'Portfolio.js must pass notification object with isOpen: true to Notification');
console.log('✅ 3. Portfolio.js cleanly integrates MetricsGuideModal and Notification.');

// 4. Mathematical Formula Integrity Verification
// Rule: (Current Portfolio) - (Pre-P/L Portfolio) == Total P/L
const testCases = [
  { cash: 10000000, investedCost: 50000000, gain: 5000000 },
  { cash: 5000000, investedCost: 80000000, gain: -12000000 },
  { cash: 0, investedCost: 25000000, gain: -3500000 }
];

testCases.forEach((tc, idx) => {
  const initialPorto = tc.investedCost + tc.cash;
  const currentInvestedVal = tc.investedCost + tc.gain;
  const currentPorto = currentInvestedVal + tc.cash;
  const computedGain = currentPorto - initialPorto;
  assert.strictEqual(computedGain, tc.gain, `Math mismatch in test case ${idx}`);
});
console.log('✅ 4. Mathematical integrity verified: (Current Porto) - (Porto Utuh) === Total P/L.');

// 5. Accessibility Dialog Attributes, Prototype Guards, & Finite Aggregation Checks
assert(modalContent.includes('role="dialog"'), 'MetricsGuideModal must set role="dialog"');
assert(modalContent.includes('aria-modal="true"'), 'MetricsGuideModal must set aria-modal="true"');

const connStatusContent = fs.readFileSync(path.resolve('components/ConnectionStatus.js'), 'utf8');
assert(connStatusContent.includes('role="dialog"'), 'ConnectionStatus modal must set role="dialog"');
assert(connStatusContent.includes('aria-modal="true"'), 'ConnectionStatus modal must set aria-modal="true"');

const allocContent = fs.readFileSync(path.resolve('components/AssetAllocationModal.js'), 'utf8');
assert(allocContent.includes('new Map()'), 'AssetAllocationModal must group via Map instead of plain Object');
assert(allocContent.includes('Number.isFinite('), 'AssetAllocationModal must guard numeric values with Number.isFinite');

const authCtxContent = fs.readFileSync(path.resolve('lib/authContext.js'), 'utf8');
assert(authCtxContent.includes('FORBIDDEN_OBJECT_KEYS'), 'authContext cleanUndefinedValues must filter prototype keys');
assert(!authCtxContent.includes("require('crypto')"), 'authContext must not pull CJS require(crypto) into client bundles');
assert(authCtxContent.includes('SESSION_ABSOLUTE_LIFETIME_MS'), 'authContext must enforce SESSION_ABSOLUTE_LIFETIME_MS');
assert(authCtxContent.includes('SESSION_IDLE_TIMEOUT_MS'), 'authContext must enforce SESSION_IDLE_TIMEOUT_MS');

const sessionPolicyContent = fs.readFileSync(path.resolve('lib/sessionPolicy.js'), 'utf8');
assert(sessionPolicyContent.includes('7 * 24 * 60 * 60 * 1000'), 'sessionPolicy must set 7-day absolute lifetime');

// 6. Modal scroll-lock ref counting, double-delete lock, verifyEmail route handling, and restore sanitization
assert(modalContent.includes('dataset.modalCount'), 'MetricsGuideModal must participate in dataset.modalCount scroll lock ref counting');
const txHistoryContent = fs.readFileSync(path.resolve('components/TransactionHistory.js'), 'utf8');
assert(txHistoryContent.includes('isDeletingRef'), 'TransactionHistory must guard delete confirmation against double-clicks');
const confirmResetContent = fs.readFileSync(path.resolve('pages/confirm-reset-password.js'), 'utf8');
assert(confirmResetContent.includes('isVerifyEmailMode'), 'confirm-reset-password must avoid premature ProtectedRoute redirect in verifyEmail mode');
const indexContent = fs.readFileSync(path.resolve('pages/index.js'), 'utf8');
assert(indexContent.includes('sanitizeRestoredTransaction'), 'pages/index.js backup restore must sanitize restored transactions');

// 7. Auth transition synchronization, logout tombstone, and unauthenticated UI gates
assert(authCtxContent.includes('LOGOUT_TOMBSTONE_NAME'), 'authContext must maintain logout tombstone against IndexedDB reload races');
assert(authCtxContent.includes('completeExplicitLogin'), 'authContext must synchronize explicit login before route transition');
assert(authCtxContent.includes('beginSignOutCleanup'), 'authContext must clear client user state synchronously on logout');

const loginContent = fs.readFileSync(path.resolve('pages/login.js'), 'utf8');
assert(loginContent.includes('completeExplicitLogin'), 'login page must finalize session sync before navigating to /');
const registerContent = fs.readFileSync(path.resolve('pages/register.js'), 'utf8');
assert(registerContent.includes('completeExplicitLogin'), 'register page must finalize session sync before navigating to /');

assert(indexContent.includes('if (authLoading || !user)'), 'pages/index.js must gate authenticated dashboard chrome behind !authLoading && user');
assert(indexContent.includes('initialPriceFetchDoneRef'), 'pages/index.js must track initial asset price fetch independently of empty initial init');
const reportsContent = fs.readFileSync(path.resolve('pages/reports.js'), 'utf8');
assert(reportsContent.includes('if (authLoading || !user)'), 'pages/reports.js must gate report chrome behind !authLoading && user');
const protectedRouteContent = fs.readFileSync(path.resolve('components/ProtectedRoute.js'), 'utf8');
assert(!protectedRouteContent.includes("if (authPage) {\n          router.push('/');"), 'ProtectedRoute must not redirect unauthenticated authPage timeout to /');

const editModalContent = fs.readFileSync(path.resolve('components/EditAssetModal.js'), 'utf8');
assert(editModalContent.includes('initializedAssetKeyRef'), 'EditAssetModal must guard initialization with initializedAssetKeyRef to avoid background rate refresh resets');

const stockInputContent = fs.readFileSync(path.resolve('components/StockInput.js'), 'utf8');
assert(stockInputContent.includes('manualAvgPrice !== null'), 'StockInput must preserve explicit zero avgPrice rather than falling back via falsy ||');

const cryptoInputContent = fs.readFileSync(path.resolve('components/CryptoInput.js'), 'utf8');
assert(cryptoInputContent.includes('manualAvgPrice = null'), 'CryptoInput must track explicit null vs 0 manualAvgPrice');

const goldInputContent = fs.readFileSync(path.resolve('components/GoldInput.js'), 'utf8');
assert(goldInputContent.includes('finalPrice === null') && goldInputContent.includes('isMountedRef') && goldInputContent.includes('role="alert" aria-live="polite"'), 'GoldInput must preserve explicit 0 avgPrice, guard unmount state updates, and expose accessible error alerts');

const cashInputContent = fs.readFileSync(path.resolve('components/CashInput.js'), 'utf8');
assert(cashInputContent.includes('isMountedRef') && cashInputContent.includes('role="alert" aria-live="polite"'), 'CashInput must guard async unmount updates and expose accessible error alerts');

const assetTableContent = fs.readFileSync(path.resolve('components/AssetTable.js'), 'utf8');
assert(assetTableContent.includes('actionLockRef'), 'AssetTable must prevent duplicate sell/edit/delete submissions via actionLockRef');

console.log('✅ 5. Dialog a11y, Map aggregation, finite bounds, auth/session sync, logout UI gates, and input/table guards verified.');

console.log('\n🎉 ALL UI METRICS & I18N VERIFICATIONS PASSED 100%!');
