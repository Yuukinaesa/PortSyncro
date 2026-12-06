// lib/telegramBot.js
// Core Telegram Bot logic for PortSyncro
// Handles all commands, Firestore operations, and Telegram API communication
// SYNCED: Uses same price fetching, exchange rate, and calculation logic as website

import { secureLogger, RateLimiter } from './security.js';
import admin, { adminDb, getAdminDb, FieldValue } from './firebaseAdmin.js';
import { fetchStockPrices, fetchCryptoPrices, fetchGoldPrices } from './fetchPrices.js';
import { fetchExchangeRate } from './fetchExchangeRate.js';
import { calculatePositionFromTransactions, normalizeNumberInput, parseFinitePositive } from './utils.js';
import * as fmt from './telegramFormatter.js';

const linkFailureLimiter = new RateLimiter(10 * 60 * 1000, 5, 2000); // Max 5 failed /link attempts per 10 min
const mutationRateLimiter = new RateLimiter(10 * 1000, 6, 2000);   // Max 6 mutating commands per 10 sec per sender
const processedUpdateIds = new Map();
const MAX_TRACKED_UPDATES = 2000;

function trackUpdateIdInMemory(key) {
  processedUpdateIds.set(key, Date.now());
  while (processedUpdateIds.size > MAX_TRACKED_UPDATES) {
    const oldest = processedUpdateIds.keys().next().value;
    if (oldest === undefined) break;
    processedUpdateIds.delete(oldest);
  }
}

/**
 * Normalize and parse finite positive user numbers safely (rejects Infinity/1e999, NaN, <=0, >1e14).
 */
export function parseBotNumber(rawValue, { preferDecimalDot = false, allowZero = false, max = 1e14 } = {}) {
  const normalized = normalizeNumberInput(rawValue, { preferDecimalDot });
  return parseFinitePositive(normalized, { preferDecimalDot: true, allowZero, max });
}

/**
 * Claim Telegram update_id atomically across instances before running commands.
 * Prevents duplicate writes when Telegram retries timed-out webhook deliveries.
 */
export async function claimTelegramUpdate(update) {
  const updateId = update?.update_id;
  const production = process.env.NODE_ENV === 'production';
  if (updateId === undefined || updateId === null) {
    if (production) {
      const error = new Error('Durable Telegram update claim requires an update_id');
      error.code = 'TELEGRAM_UPDATE_CLAIM_UNAVAILABLE';
      throw error;
    }
    return true;
  }
  const key = String(updateId);

  if (processedUpdateIds.has(key)) return false;

  try {
    const db = getAdminDb();
    if (!db) {
      if (production) {
        const error = new Error('Durable Telegram update claim is unavailable');
        error.code = 'TELEGRAM_UPDATE_CLAIM_UNAVAILABLE';
        throw error;
      }
    } else {
      const msgObj = update.message || update.channel_post || update.edited_message || update.edited_channel_post || update.callback_query?.message;
      const claim = await db.collection('telegram_updates').doc(key).create({
        updateId: Number(updateId) || key,
        chatId: msgObj?.chat?.id !== undefined ? String(msgObj.chat.id) : null,
        createdAt: new Date().toISOString()
      });
      if (!claim.created) {
        trackUpdateIdInMemory(key);
        return false;
      }
    }
  } catch (err) {
    if (production) {
      secureLogger.error('[TelegramBot] Durable update_id claim failed:', err?.message || err);
      const error = new Error('Durable Telegram update claim is unavailable');
      error.code = 'TELEGRAM_UPDATE_CLAIM_UNAVAILABLE';
      throw error;
    }
    secureLogger.warn(`[TelegramBot] Distributed update_id claim fallback for ${key}:`, err?.message || err);
  }

  trackUpdateIdInMemory(key);
  return true;
}

/**
 * Get dynamic Telegram Bot API base URL
 */
export function getTelegramApi() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  return `https://api.telegram.org/bot${token}`;
}

// Vercel Hobby has a 10-second timeout. We need to finish within ~8s.
const VERCEL_SAFE_TIMEOUT = 8000;
// Cron endpoint has maxDuration: 60s, but external services like cron-job.org timeout at 30s.
// 12s is a sweet spot: more than the 8s webhook limit, but safe for 30s total execution.
const CRON_SAFE_TIMEOUT = 12000;

/**
 * Race a promise against a timeout
 */
function withTimeout(promise, ms, fallback = null) {
  let timerId = null;
  const timeoutPromise = new Promise((resolve) => {
    timerId = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== null) clearTimeout(timerId);
  });
}

/**
 * Fallback: Rebuild from transactions with zero prices
 * Used when live price fetch times out
 * IMPORTANT: We NEVER use cached history snapshots as they may contain stale/ghost assets.
 * Instead, we rebuild from transactions (source of truth) but with last-known or zero prices.
 */
async function getUserAssetsFallback(uid) {
  const db = getAdminDb();
  if (!db) return null;
  try {
    // ALWAYS rebuild from transactions — they are the ONLY source of truth.
    // History snapshots can contain stale assets that were already sold/deleted.
    const transactions = await getAllUserTransactions(uid);
    
    if (transactions.length === 0) {
      // No transactions, try user doc as absolute last resort
      const userDoc = await db.collection('users').doc(uid).get();
      if (!userDoc.exists) return null;
      const data = userDoc.data();
      const savedRate = Number(data.exchangeRate);
      return {
        assets: data.assets || { stocks: [], crypto: [], gold: [], cash: [] },
        exchangeRate: (Number.isFinite(savedRate) && savedRate > 0) ? savedRate : null,
        prices: {},
        transactions: [],
        isCached: true
      };
    }

    // Get real saved exchange rate from most recent history or user doc (zero dummy fallback)
    let exchangeRate = null;
    try {
      const historyRef = db.collection('users').doc(uid).collection('history');
      const recentSnapshot = await historyRef.orderBy('timestamp', 'desc').limit(1).get();
      if (!recentSnapshot.empty) {
        const histData = recentSnapshot.docs[0].data();
        const histRate = Number(histData.exchangeRate);
        if (Number.isFinite(histRate) && histRate > 0) {
          exchangeRate = histRate;
        }
      }
      if (!exchangeRate) {
        const userDoc = await db.collection('users').doc(uid).get();
        const docRate = Number(userDoc.data()?.exchangeRate);
        if (Number.isFinite(docRate) && docRate > 0) {
          exchangeRate = docRate;
        }
      }
    } catch (e) { /* leave null when unavailable */ }

    // Rebuild assets from transactions with empty prices
    // This ensures we show ONLY assets that actually exist in the user's portfolio
    const assets = rebuildAssetsFromTransactions(transactions, {}, exchangeRate);

    secureLogger.warn(`[TelegramBot] Fallback: rebuilt ${assets.stocks?.length || 0} stocks, ${assets.crypto?.length || 0} crypto from ${transactions.length} transactions (NO live prices)`);

    return {
      assets,
      exchangeRate,
      prices: {},
      transactions,
      isCached: true
    };
  } catch (error) {
    secureLogger.error('[TelegramBot] getUserAssetsFallback error:', error);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════
// TELEGRAM API METHODS
// ═══════════════════════════════════════════════════════════════

function telegramPost(api, method, payload, timeoutMs = 10000) {
  return fetch(`${api}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs)
  });
}

function stripTelegramHtml(text) {
  return String(text || '')
    .replace(/<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|tg-spoiler|a)>/gi, '')
    .replace(/<a\s[^>]*>/gi, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

/**
 * Send a text message to a Telegram chat
 */
export async function sendMessage(chatId, text, options = {}) {
  const api = getTelegramApi();
  if (!api) {
    secureLogger.error('[TelegramBot] sendMessage aborted: TELEGRAM_BOT_TOKEN not configured');
    return null;
  }

  // If parseMode is explicitly passed as false or null, disable parse_mode.
  // Default to HTML if not specified.
  const { parseMode: optParseMode, ...restOptions } = options;
  const parseMode = optParseMode !== undefined ? optParseMode : 'HTML';

  try {
    const body = {
      chat_id: chatId,
      text: text,
      disable_web_page_preview: true,
      ...restOptions
    };

    if (parseMode) {
      body.parse_mode = parseMode;
    } else {
      delete body.parse_mode;
    }

    const response = await telegramPost(api, 'sendMessage', body, 10000);

    const result = await response.json();
    if (!result.ok) {
      secureLogger.error('[TelegramBot] sendMessage error:', result.description);

      // Auto-fallback: If HTML parsing failed due to special characters, strip formatting tags and retry as plain text
      if (body.parse_mode && result.description && result.description.toLowerCase().includes('parse')) {
        secureLogger.warn('[TelegramBot] HTML parse failed, retrying sendMessage without parse_mode');
        delete body.parse_mode;
        body.text = stripTelegramHtml(body.text);
        const retryResponse = await telegramPost(api, 'sendMessage', body, 10000);
        return await retryResponse.json();
      }
    }
    return result;
  } catch (error) {
    secureLogger.error('[TelegramBot] sendMessage fetch error:', error);
    return null;
  }
}

/**
 * Send a message with inline keyboard buttons
 */
export async function sendMessageWithButtons(chatId, text, buttons) {
  return sendMessage(chatId, text, {
    reply_markup: JSON.stringify({
      inline_keyboard: buttons
    })
  });
}

/**
 * Send a "typing..." action indicator
 */
async function sendTyping(chatId) {
  const api = getTelegramApi();
  if (!api) return;
  try {
    await telegramPost(api, 'sendChatAction', { chat_id: chatId, action: 'typing' }, 4000);
  } catch (e) { /* ignore */ }
}

// ═══════════════════════════════════════════════════════════════
// LIVE DATA FETCHING (Same sources as website)
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch live exchange rate — uses same fetchExchangeRate() as website
 * Falls back to Firestore-saved rate (user doc or latest history), never a dummy rate.
 */
async function getLiveExchangeRate(uid) {
  try {
    // 1. Try live fetch (same API as website)
    const result = await fetchExchangeRate();
    if (result && result.rate && result.rate > 0) {
      secureLogger.log(`[TelegramBot] Live exchange rate: ${result.rate} (${result.source})`);
      return result.rate;
    }
  } catch (e) {
    secureLogger.warn('[TelegramBot] Live exchange rate fetch failed:', e.message);
  }

  // 2. Fallback to Firestore-saved rate (user doc or latest history)
  const db = getAdminDb();
  if (uid && db) {
    try {
      const userDoc = await db.collection('users').doc(uid).get();
      const savedRate = Number(userDoc.data()?.exchangeRate);
      if (Number.isFinite(savedRate) && savedRate > 0) {
        secureLogger.log(`[TelegramBot] Using Firestore exchange rate: ${savedRate}`);
        return savedRate;
      }
      const histSnap = await db.collection('users').doc(uid).collection('history').orderBy('timestamp', 'desc').limit(1).get();
      if (!histSnap.empty) {
        const histRate = Number(histSnap.docs[0].data()?.exchangeRate);
        if (Number.isFinite(histRate) && histRate > 0) {
          secureLogger.log(`[TelegramBot] Using last snapshot exchange rate: ${histRate}`);
          return histRate;
        }
      }
    } catch (e) { /* continue */ }
  }

  // 3. No dummy rate available
  secureLogger.warn('[TelegramBot] Live and cached exchange rates are unavailable');
  return null;
}

/**
 * Fetch live prices for user's assets — same logic as website's performPriceFetch
 */
async function getLivePrices(assets, { timeout = 5000 } = {}) {
  const prices = {};

  try {
    // Collect tickers
    const stockTickers = [];
    const cryptoSymbols = [];

    (assets?.stocks || []).forEach(s => {
      if (s.useManualPrice) return; // Skip manual-priced assets
      const tickerKey = s.market === 'US' ? s.ticker : `${s.ticker}.JK`;
      stockTickers.push(tickerKey);
    });

    (assets?.crypto || []).forEach(c => {
      if (c.useManualPrice) return;
      cryptoSymbols.push(c.symbol);
    });

    // Fetch in parallel with individual timeouts (use provided timeout)
    const [stockPrices, cryptoPrices, goldPrices] = await Promise.allSettled([
      stockTickers.length > 0 ? withTimeout(fetchStockPrices(stockTickers), timeout, {}) : Promise.resolve({}),
      cryptoSymbols.length > 0 ? withTimeout(fetchCryptoPrices(cryptoSymbols), timeout, {}) : Promise.resolve({}),
      (assets?.gold || []).length > 0 ? withTimeout(fetchGoldPrices(), timeout, null) : Promise.resolve(null)
    ]);

    // Merge stock prices
    if (stockPrices.status === 'fulfilled' && stockPrices.value) {
      Object.assign(prices, stockPrices.value);
    }

    // Merge crypto prices
    if (cryptoPrices.status === 'fulfilled' && cryptoPrices.value) {
      Object.assign(prices, cryptoPrices.value);
    }

    // Merge gold prices
    if (goldPrices.status === 'fulfilled' && goldPrices.value) {
      prices.gold = goldPrices.value;
    }
  } catch (error) {
    secureLogger.error('[TelegramBot] getLivePrices error:', error);
  }

  return prices;
}

/**
 * Rebuild assets from transactions — SAME as portfolioStateManager
 * This ensures Telegram shows the same data as the website
 */
function rebuildAssetsFromTransactions(transactions, prices, exchangeRate) {
  if (!transactions || transactions.length === 0) {
    return { stocks: [], crypto: [], gold: [], cash: [] };
  }

  const stocksMap = new Map();
  const cryptoMap = new Map();
  const goldMap = new Map();
  const cashMap = new Map();

  // Filter out deleted-from-history transactions
  const validTransactions = transactions.filter(tx => tx.deletedFromHistory !== true);
  const sortedTransactions = [...validTransactions].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

  sortedTransactions.forEach(tx => {
    if (tx.assetType === 'stock' && tx.ticker) {
      const brokerKey = tx.broker ? `|${tx.broker.trim().toUpperCase()}` : '';
      const key = tx.ticker.toUpperCase() + brokerKey;
      if (!stocksMap.has(key)) stocksMap.set(key, []);
      stocksMap.get(key).push(tx);
    } else if (tx.assetType === 'crypto' && tx.symbol) {
      const exchangeKey = tx.exchange ? `|${tx.exchange.trim().toUpperCase()}` : '';
      const key = tx.symbol.toUpperCase() + exchangeKey;
      if (!cryptoMap.has(key)) cryptoMap.set(key, []);
      cryptoMap.get(key).push(tx);
    } else if (tx.assetType === 'cash' && tx.ticker) {
      const key = tx.ticker.toUpperCase();
      if (!cashMap.has(key)) cashMap.set(key, []);
      cashMap.get(key).push(tx);
    } else if (tx.assetType === 'gold' && tx.ticker) {
      const brokerKey = tx.broker ? `|${tx.broker.trim().toUpperCase()}` : '';
      const key = tx.ticker.toUpperCase() + brokerKey;
      if (!goldMap.has(key)) goldMap.set(key, []);
      goldMap.get(key).push(tx);
    }
  });

  // Build stocks
  const stocks = Array.from(stocksMap.entries()).map(([key, txs]) => {
    const firstTx = txs.find(t => t.ticker) || txs[0];
    const ticker = firstTx ? firstTx.ticker.toUpperCase() : key.split('|')[0];
    const broker = firstTx ? firstTx.broker : (key.includes('|') ? key.split('|')[1] : undefined);
    const sampleTx = txs.find(t => t.market) || txs[0];
    let market = sampleTx?.market || (sampleTx?.currency === 'USD' ? 'US' : 'IDX');

    const priceData = prices[`${ticker}.JK`] || prices[ticker];
    let currentPrice = priceData?.price || 0;

    const latestTx = txs[txs.length - 1];
    const useManualPrice = latestTx?.useManualPrice || false;
    const isManual = latestTx?.isManual || false;
    const manualPrice = latestTx?.manualPrice || null;

    if (useManualPrice && manualPrice !== null) {
      currentPrice = manualPrice;
    } else if (currentPrice === 0 && txs.length > 0) {
      currentPrice = latestTx.price || 0;
    }

    const position = calculatePositionFromTransactions(txs, currentPrice, exchangeRate);
    if (position.amount <= 0) return null;

    const totalShares = position.amount;
    let lots;
    if (market === 'US') {
      lots = totalShares;
    } else {
      lots = Math.floor(totalShares / 100);
    }

    return {
      ticker, lots, market,
      avgPrice: position.avgPrice,
      totalCost: position.totalCost,
      totalCostIDR: position.totalCostIDR,
      totalCostUSD: position.totalCostUSD,
      currentPrice,
      gain: position.gain,
      gainIDR: position.gainIDR,
      gainUSD: position.gainUSD,
      porto: position.porto,
      portoIDR: position.portoIDR,
      portoUSD: position.portoUSD,
      gainPercentage: position.gainPercentage,
      currency: market === 'US' ? 'USD' : 'IDR',
      assetType: 'stock',
      broker,
      useManualPrice, isManual, manualPrice,
    };
  }).filter(Boolean);

  // Build crypto
  const crypto = Array.from(cryptoMap.entries()).map(([key, txs]) => {
    const firstTx = txs.find(t => t.symbol) || txs[0];
    const symbol = firstTx ? firstTx.symbol.toUpperCase() : key.split('|')[0];
    const exchange = firstTx ? firstTx.exchange : (key.includes('|') ? key.split('|')[1] : undefined);

    let currentPrice = prices[symbol]?.price || 0;
    const latestTx = txs[txs.length - 1];
    const useManualPrice = latestTx?.useManualPrice || false;
    const isManual = latestTx?.isManual || false;
    const manualPrice = latestTx?.manualPrice || null;

    if (useManualPrice && manualPrice !== null) {
      currentPrice = manualPrice;
    } else if (currentPrice === 0 && txs.length > 0) {
      currentPrice = latestTx.price || 0;
    }

    const position = calculatePositionFromTransactions(txs, currentPrice, exchangeRate);
    if (position.amount <= 0) return null;

    return {
      symbol,
      amount: position.amount,
      avgPrice: position.avgPrice,
      totalCost: position.totalCost,
      totalCostIDR: position.totalCostIDR,
      totalCostUSD: position.totalCostUSD,
      currentPrice,
      gain: position.gain,
      gainIDR: position.gainIDR,
      gainUSD: position.gainUSD,
      porto: position.porto,
      portoIDR: position.portoIDR,
      portoUSD: position.portoUSD,
      gainPercentage: position.gainPercentage,
      currency: 'USD',
      assetType: 'crypto',
      exchange,
      useManualPrice, isManual, manualPrice,
    };
  }).filter(Boolean);

  // Build cash
  const cash = Array.from(cashMap.entries()).map(([ticker, txs]) => {
    const position = calculatePositionFromTransactions(txs, 1, exchangeRate);
    if (position.amount <= 0) return null;

    return {
      ticker,
      amount: position.amount,
      avgPrice: 1,
      totalCost: position.amount,
      currentPrice: 1,
      gain: 0,
      porto: position.amount,
      portoIDR: position.amount,
      portoUSD: exchangeRate > 0 ? Math.round((position.amount / exchangeRate) * 100) / 100 : 0,
      gainPercentage: 0,
      currency: 'IDR',
      assetType: 'cash',
    };
  }).filter(Boolean);

  // Build gold
  const goldPricesData = prices.gold || {};
  const gold = Array.from(goldMap.entries()).map(([key, txs]) => {
    let currentPrice = 0;
    const firstTx = txs.find(t => t.ticker) || txs[0];
    const ticker = firstTx ? firstTx.ticker.toUpperCase() : key.split('|')[0];
    const broker = firstTx ? firstTx.broker : (key.includes('|') ? key.split('|')[1] : undefined);
    const sampleTx = txs.find(t => t.type !== 'delete') || txs[0];
    const subtype = sampleTx.subtype || 'digital';
    let brand = sampleTx.brand || 'pegadaian';

    if (ticker && ticker.includes('-')) {
      const extractedBrand = ticker.split('-')[1]?.toLowerCase();
      if (['antam', 'ubs', 'galeri24'].includes(extractedBrand)) brand = extractedBrand;
    }

    const effectiveSubtype = ticker?.toUpperCase() === 'GOLD-DIGITAL' ? 'digital' :
      (ticker?.includes('-') && ['ANTAM', 'UBS', 'GALERI24'].includes(ticker.split('-')[1]?.toUpperCase()) ? 'physical' : subtype);

    let currentChange = null;
    if (effectiveSubtype === 'digital') {
      currentPrice = goldPricesData.digital?.sellPrice || goldPricesData.digital?.price || 0;
      currentChange = goldPricesData.digital?.change ?? null;
    } else {
      const b = (brand || '').toLowerCase().trim();
      if (goldPricesData.physical && goldPricesData.physical[b]) {
        currentPrice = goldPricesData.physical[b].price || 0;
        currentChange = goldPricesData.digital?.change ?? null;
      } else if (goldPricesData.digital?.sellPrice) {
        currentPrice = goldPricesData.digital.sellPrice;
        currentChange = goldPricesData.digital?.change ?? null;
      }
    }

    const latestTx = txs[txs.length - 1];
    const useManualPrice = latestTx?.useManualPrice || false;
    const manualPrice = latestTx?.manualPrice || null;

    if (useManualPrice && manualPrice !== null) {
      currentPrice = manualPrice;
      currentChange = null;
    } else if (currentPrice === 0 && txs.length > 0) {
      currentPrice = latestTx.currentPrice || latestTx.price || 0;
    }

    const pos = calculatePositionFromTransactions(txs, currentPrice, exchangeRate);
    if (pos.amount <= 0) return null;

    return {
      ticker, name: sampleTx.name || ticker,
      weight: pos.amount, amount: pos.amount, lots: pos.amount,
      avgPrice: pos.avgPrice,
      totalCost: pos.totalCost,
      currentPrice, change: currentChange,
      gain: pos.gain,
      gainIDR: pos.gain,
      gainUSD: exchangeRate ? pos.gain / exchangeRate : 0,
      porto: pos.porto,
      portoIDR: pos.porto,
      portoUSD: exchangeRate ? pos.porto / exchangeRate : 0,
      gainPercentage: pos.gainPercentage || 0,
      currency: 'IDR',
      assetType: 'gold',
      subtype, brand, broker,
      useManualPrice, manualPrice,
    };
  }).filter(Boolean);

  return { stocks, crypto, cash, gold };
}

// ═══════════════════════════════════════════════════════════════
// ACCOUNT LINKING
// ═══════════════════════════════════════════════════════════════

async function getLinkRecord(id) {
  if (!getAdminDb() || !id) return null;
  try {
    const linkDoc = await adminDb.collection('telegram_links').doc(String(id)).get();
    if (linkDoc.exists) return linkDoc.data();

    // Fallback: check users collection by telegramChatId
    const userQuery = await adminDb.collection('users')
      .where('telegramChatId', '==', id)
      .limit(1)
      .get();
    if (!userQuery.empty) return { uid: userQuery.docs[0].id, isGroup: false, linkedBy: null, legacy: true };

    // Fallback: check numeric/string conversion
    const userQueryNum = await adminDb.collection('users')
      .where('telegramChatId', '==', Number(id))
      .limit(1)
      .get();
    if (!userQueryNum.empty) return { uid: userQueryNum.docs[0].id, isGroup: false, linkedBy: null, legacy: true };

    // Fallback: check if id is in telegramLinkedGroups array
    const groupQuery = await adminDb.collection('users')
      .where('telegramLinkedGroups', 'array-contains', Number(id))
      .limit(1)
      .get();
    if (!groupQuery.empty) return { uid: groupQuery.docs[0].id, isGroup: true, linkedBy: null, legacy: true };

    const groupQueryStr = await adminDb.collection('users')
      .where('telegramLinkedGroups', 'array-contains', String(id))
      .limit(1)
      .get();
    if (!groupQueryStr.empty) return { uid: groupQueryStr.docs[0].id, isGroup: true, linkedBy: null, legacy: true };

    return null;
  } catch (error) {
    secureLogger.error('[TelegramBot] Error getting linked UID:', error);
    return null;
  }
}

async function getLinkedUid(id) {
  const rec = await getLinkRecord(id);
  return rec ? rec.uid : null;
}

export async function linkAccount(chatId, fromId, code, displayUsername, options = {}) {
  if (!getAdminDb()) return { success: false, error: 'Server error: Database not available' };
  const limiterKey = `linkfail:${fromId || chatId}`;
  if (linkFailureLimiter.isBlocked(limiterKey)) {
    return { success: false, error: 'Terlalu banyak percobaan kode gagal. Tunggu 10 menit sebelum mencoba lagi.' };
  }

  try {
    const codesRef = adminDb.collection('telegram_link_codes');
    const snapshot = await codesRef.where('code', '==', code.toUpperCase()).where('used', '==', false).limit(1).get();
    if (snapshot.empty) {
      linkFailureLimiter.isAllowed(limiterKey);
      return { success: false, error: 'Kode tidak valid atau sudah kedaluwarsa. Buat kode baru di web PortSyncro.' };
    }

    const codeDoc = snapshot.docs[0];
    const codeData = codeDoc.data();
    const expiresAt = codeData.expiresAt?.toDate?.() || new Date(codeData.expiresAt);
    if (new Date() > expiresAt) {
      await codeDoc.ref.update({ used: true, expiredAt: new Date().toISOString() });
      linkFailureLimiter.isAllowed(limiterKey);
      return { success: false, error: 'Kode sudah kedaluwarsa. Buat kode baru di web PortSyncro.' };
    }

    // Optional @username lock check (only validates immutable Telegram @username, never mutable first_name/group title)
    const senderUsername = typeof options.rawFromUsername === 'string'
      ? options.rawFromUsername.replace(/^@+/, '').toLowerCase()
      : null;
    if (codeData.expectedUsername) {
      if (!senderUsername || senderUsername !== codeData.expectedUsername) {
        linkFailureLimiter.isAllowed(limiterKey);
        return {
          success: false,
          error: `Kode ini dikunci untuk @${fmt.escapeHTML(codeData.expectedUsername)}. Kirim dari akun Telegram tersebut atau buat kode baru di Settings.`
        };
      }
    }

    // Optimistic atomic claim BEFORE linking writes to defeat TOCTOU concurrent redemption races
    const claimPayload = {
      used: true,
      usedAt: new Date().toISOString(),
      usedByChatId: chatId,
      usedByFromId: fromId || null
    };
    if (typeof codeDoc.ref?.updateIfUnmodified === 'function' && codeDoc.updateTime) {
      const claimRes = await codeDoc.ref.updateIfUnmodified(claimPayload, codeDoc.updateTime);
      if (!claimRes.updated) {
        return { success: false, error: 'Kode sudah digunakan atau sedang diproses. Buat kode baru di web PortSyncro.' };
      }
    } else {
      await codeDoc.ref.update(claimPayload);
    }

    const uid = codeData.uid;
    const email = codeData.email || 'Unknown';
    const isGroup = Number(chatId) < 0;

    // 1. Link the primary CHAT (chatId) in telegram_links
    await adminDb.collection('telegram_links').doc(String(chatId)).set({
      uid, email, username: displayUsername || null,
      linkedAt: new Date().toISOString(),
      chatId,
      isGroup,
      linkedBy: fromId || null,
      linkedByUsername: senderUsername || null
    }, { merge: true });

    // 2. If called in a group by a user, ALSO link the user's personal Telegram ID (fromId)
    // so the owner can manage writes from both private chat and their linked group
    if (fromId && String(fromId) !== String(chatId)) {
      await adminDb.collection('telegram_links').doc(String(fromId)).set({
        uid, email, username: displayUsername || null,
        linkedAt: new Date().toISOString(),
        chatId: fromId,
        isGroup: false,
        linkedViaGroup: chatId
      }, { merge: true });
    }

    // 3. Update users document carefully:
    // If private chat (chatId > 0), set primary telegramChatId.
    // If group (chatId < 0), preserve existing private telegramChatId if already set!
    const userDoc = await adminDb.collection('users').doc(uid).get();
    const existingUserData = userDoc.exists ? userDoc.data() : {};

    const userUpdates = {
      telegramUsername: senderUsername || displayUsername || existingUserData.telegramUsername || null,
      telegramLinkedAt: new Date().toISOString()
    };

    if (!isGroup) {
      // In private chat: primary telegramChatId
      userUpdates.telegramChatId = chatId;
    } else {
      // In group/channel: preserve private chat and add group to linked groups
      if (!existingUserData.telegramChatId && fromId) {
        userUpdates.telegramChatId = fromId;
      }
      userUpdates.telegramGroupChatId = chatId;
      userUpdates.telegramLinkedGroups = FieldValue.arrayUnion(chatId);
    }

    await adminDb.collection('users').doc(uid).update(userUpdates);

    // 4. Autopilot target:
    // Always keep or set private chat as preferred target for autopilot, or group if user linked group
    const targetAutoChat = existingUserData.telegramChatId || (isGroup ? fromId || chatId : chatId);
    await adminDb.collection('telegram_autopilot').doc(uid).set({
      uid,
      chatId: targetAutoChat,
      enabled: true,
      enabledAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }, { merge: true });

    return { success: true, email, isGroup };
  } catch (error) {
    secureLogger.error('[TelegramBot] linkAccount error:', error);
    return { success: false, error: 'Terjadi kesalahan saat menghubungkan akun.' };
  }
}

export async function unlinkAccount(chatId, fromId, resolvedUid = null) {
  if (!getAdminDb()) return false;
  try {
    let uid = resolvedUid;

    const linkDoc = await adminDb.collection('telegram_links').doc(String(chatId)).get();
    if (linkDoc.exists) {
      if (!uid) uid = linkDoc.data().uid;
      await adminDb.collection('telegram_links').doc(String(chatId)).delete();
    }

    // If unlinking inside a group/channel, only unlink that specific group so private chat stays intact!
    if (Number(chatId) < 0 && uid) {
      const userSnap = await adminDb.collection('users').doc(uid).get();
      const uData = userSnap.exists ? (userSnap.data() || {}) : {};
      const remainingGroups = Array.isArray(uData.telegramLinkedGroups)
        ? uData.telegramLinkedGroups.filter(gid => String(gid) !== String(chatId))
        : [];
      const userGroupUpdate = {
        telegramLinkedGroups: FieldValue.arrayRemove(chatId)
      };
      if (String(uData.telegramGroupChatId) === String(chatId)) {
        userGroupUpdate.telegramGroupChatId = remainingGroups[0] ?? FieldValue.delete();
      }
      await adminDb.collection('users').doc(uid).update(userGroupUpdate);

      await adminDb.collection('telegram_autopilot').doc(String(chatId)).delete().catch(e => secureLogger.warn('[TelegramBot] group autopilot cleanup:', e?.message));
      const autoDoc = await adminDb.collection('telegram_autopilot').doc(uid).get();
      if (autoDoc.exists && String(autoDoc.data()?.chatId) === String(chatId)) {
        const nextAutoChat = uData.telegramChatId || remainingGroups[0] || null;
        if (nextAutoChat) {
          await adminDb.collection('telegram_autopilot').doc(uid).set({ chatId: nextAutoChat }, { merge: true });
        } else {
          await adminDb.collection('telegram_autopilot').doc(uid).set({ enabled: false, chatId: null }, { merge: true });
        }
      }
      return true;
    }

    // In private chat (full unlink): revoke ALL telegram_links & telegram_autopilot docs referencing this uid
    const idsToDelete = new Set([chatId, fromId].filter(Boolean).map(String));
    if (fromId) {
      const fromDoc = await adminDb.collection('telegram_links').doc(String(fromId)).get();
      if (fromDoc.exists && !uid) {
        uid = fromDoc.data().uid;
      }
    }

    if (uid) {
      try {
        const allUserLinks = await adminDb.collection('telegram_links').where('uid', '==', uid).get();
        allUserLinks.docs.forEach(d => {
          if (d.id) idsToDelete.add(String(d.id));
        });
      } catch (qErr) {
        secureLogger.warn('[TelegramBot] telegram_links full unlink query failed:', qErr?.message);
      }

      try {
        const userSnap = await adminDb.collection('users').doc(uid).get();
        const uData = userSnap.exists ? (userSnap.data() || {}) : {};
        if (uData.telegramChatId) idsToDelete.add(String(uData.telegramChatId));
        if (uData.telegramGroupChatId) idsToDelete.add(String(uData.telegramGroupChatId));
        if (Array.isArray(uData.telegramLinkedGroups)) {
          uData.telegramLinkedGroups.forEach(gid => {
            if (gid !== null && gid !== undefined && gid !== '') idsToDelete.add(String(gid));
          });
        }
      } catch (uErr) {
        secureLogger.warn('[TelegramBot] user lookup during unlink failed:', uErr?.message);
      }

      for (const id of idsToDelete) {
        await adminDb.collection('telegram_links').doc(id).delete().catch(e => secureLogger.warn('[TelegramBot] link delete:', e?.message));
        await adminDb.collection('telegram_autopilot').doc(id).delete().catch(e => secureLogger.warn('[TelegramBot] autopilot delete:', e?.message));
      }
      await adminDb.collection('telegram_autopilot').doc(String(uid)).delete().catch(e => secureLogger.warn('[TelegramBot] autopilot delete:', e?.message));
      await adminDb.collection('users').doc(uid).update({
        telegramChatId: FieldValue.delete(),
        telegramGroupChatId: FieldValue.delete(),
        telegramLinkedGroups: FieldValue.delete(),
        telegramUsername: FieldValue.delete(),
        telegramLinkedAt: FieldValue.delete()
      });
    } else {
      for (const id of idsToDelete) {
        await adminDb.collection('telegram_links').doc(id).delete().catch(e => secureLogger.warn('[TelegramBot] link delete:', e?.message));
      }
    }
    return true;
  } catch (error) {
    secureLogger.error('[TelegramBot] unlinkAccount error:', error);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════
// USER DATA ACCESS (Firestore) — Now reads TRANSACTIONS
// ═══════════════════════════════════════════════════════════════

/**
 * Normalize a Firestore Timestamp or various date formats to ISO string.
 * Dashboard uses serverTimestamp() which returns a Firestore Timestamp object,
 * NOT an ISO string. Without normalization, new Date(firestoreTimestamp) returns
 * Invalid Date, breaking chronological sorting in rebuildAssetsFromTransactions.
 */
function normalizeTimestamp(ts) {
  if (!ts) return new Date(0).toISOString();
  // Firestore Admin SDK Timestamp: has toDate()
  if (ts && typeof ts.toDate === 'function') return ts.toDate().toISOString();
  // Firestore Timestamp-like object: { _seconds, _nanoseconds }
  if (ts && typeof ts._seconds === 'number') return new Date(ts._seconds * 1000).toISOString();
  // Firestore Timestamp-like object: { seconds, nanoseconds }
  if (ts && typeof ts.seconds === 'number') return new Date(ts.seconds * 1000).toISOString();
  // Already a string or Date
  const d = new Date(ts);
  if (!isNaN(d.getTime())) return d.toISOString();
  return new Date(0).toISOString();
}

/**
 * Get ALL user transactions from Firestore
 * The website builds portfolio from transactions, so Telegram must too
 * CRITICAL: Normalizes Firestore Timestamp objects to ISO strings so that
 * rebuildAssetsFromTransactions can sort them correctly.
 */
async function getAllUserTransactions(uid) {
  const db = getAdminDb();
  if (!db) return [];
  try {
    const txRef = db.collection('users').doc(uid).collection('transactions');
    const snapshot = await txRef.orderBy('timestamp', 'asc').get();
    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        // Normalize timestamp to ISO string for consistent sorting
        timestamp: normalizeTimestamp(data.timestamp)
      };
    });
  } catch (error) {
    secureLogger.error('[TelegramBot] getAllUserTransactions error:', error);
    return [];
  }
}

/**
 * Get user's recent transactions for history display
 */
async function getRecentTransactions(uid, limit = 10) {
  const db = getAdminDb();
  if (!db) return [];
  try {
    const txRef = db.collection('users').doc(uid).collection('transactions');
    const snapshot = await txRef.orderBy('timestamp', 'desc').limit(limit).get();
    return snapshot.docs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        ...data,
        timestamp: normalizeTimestamp(data.timestamp)
      };
    });
  } catch (error) {
    secureLogger.error('[TelegramBot] getRecentTransactions error:', error);
    return [];
  }
}

/**
 * Build the complete portfolio state — same as website
 * 1. Fetch all transactions
 * 2. Fetch live exchange rate
 * 3. Rebuild assets from transactions
 * 4. Fetch live prices
 * 5. Update asset values with live prices
 */
async function getFullPortfolio(uid, { timeout = VERCEL_SAFE_TIMEOUT } = {}) {
  // Try live rebuild with timeout protection
  const livePortfolio = await withTimeout(
    _getFullPortfolioLive(uid, timeout),
    timeout - 500, // Leave 0.5s buffer for response
    null
  );

  if (livePortfolio) {
    secureLogger.log(`[TelegramBot] Live portfolio: ${livePortfolio.assets?.stocks?.length || 0} stocks, ${livePortfolio.assets?.crypto?.length || 0} crypto`);
    return livePortfolio;
  }

  // Fallback: Rebuild from transactions (NOT stale history snapshots)
  secureLogger.warn('[TelegramBot] Live portfolio fetch timed out, rebuilding from transactions...');
  const cached = await getUserAssetsFallback(uid);
  if (cached) {
    secureLogger.warn(`[TelegramBot] Fallback portfolio: ${cached.assets?.stocks?.length || 0} stocks, ${cached.assets?.crypto?.length || 0} crypto (isCached=${cached.isCached})`);
    return cached;
  }

  // Ultimate fallback (no dummy data)
  secureLogger.error('[TelegramBot] All portfolio fetch methods failed for UID:', uid);
  return { assets: { stocks: [], crypto: [], gold: [], cash: [] }, prices: {}, exchangeRate: null, transactions: [] };
}

/**
 * Internal: Full live portfolio fetch (may be slow)
 */
async function _getFullPortfolioLive(uid, timeout) {
  // Step 1 & 2: Get transactions and exchange rate in parallel
  const [transactions, exchangeRate] = await Promise.all([
    getAllUserTransactions(uid),
    getLiveExchangeRate(uid)
  ]);

  // Step 3: Do a preliminary build to know which tickers we need prices for
  const prelimAssets = rebuildAssetsFromTransactions(transactions, {}, exchangeRate);

  // Step 4: Fetch live prices for those tickers (pass timeout)
  // Give it slightly less than the overall timeout so the function can still return gracefully
  const fetchTimeout = timeout ? timeout - 500 : 5000;
  const prices = await getLivePrices(prelimAssets, { timeout: fetchTimeout });

  // Step 5: Rebuild with live prices
  const assets = rebuildAssetsFromTransactions(transactions, prices, exchangeRate);

  return { assets, prices, exchangeRate, transactions };
}

/**
 * Add a transaction to user's portfolio
 */
async function addTransaction(uid, transaction, { docId = null } = {}) {
  const db = getAdminDb();
  if (!db) return null;
  try {
    const txRef = db.collection('users').doc(uid).collection('transactions');
    const nowIso = new Date().toISOString();
    const payload = {
      ...transaction,
      timestamp: transaction.timestamp || nowIso,
      createdAt: nowIso,
      source: 'telegram'
    };

    if (docId) {
      const targetDoc = txRef.doc(docId);
      const createdRes = await targetDoc.create(payload);
      if (!createdRes.created) {
        secureLogger.log(`[TelegramBot] Idempotent duplicate transaction skipped: ${docId} for user ${uid}`);
      } else {
        secureLogger.log(`[TelegramBot] Transaction created idempotently: ${docId} for user ${uid}`);
      }
      return docId;
    }

    const docRef = await txRef.add(payload);
    secureLogger.log(`[TelegramBot] Transaction added: ${docRef.id} for user ${uid}`);
    return docRef.id;
  } catch (error) {
    secureLogger.error('[TelegramBot] addTransaction error:', error);
    return null;
  }
}

async function addTransactionsBatch(uid, transactions, { updateId = null } = {}) {
  const db = getAdminDb();
  if (!db) return { ok: false };
  if (!Array.isArray(transactions) || transactions.length === 0) return { ok: true, ids: [] };

  try {
    const txRef = db.collection('users').doc(uid).collection('transactions');
    const batch = db.batch();
    const nowIso = new Date().toISOString();
    const ids = [];

    transactions.forEach((tx, idx) => {
      const deterministicId = (updateId !== null && updateId !== undefined) ? `tg_${updateId}_${idx}` : null;
      const docRef = deterministicId ? txRef.doc(deterministicId) : txRef.doc();
      ids.push(docRef.id);
      batch.create(docRef, {
        ...tx,
        timestamp: tx.timestamp || nowIso,
        createdAt: nowIso,
        source: 'telegram'
      });
    });

    await batch.commit();
    secureLogger.log(`[TelegramBot] Atomic batch committed (${ids.length} txs) for user ${uid}`);
    return { ok: true, ids };
  } catch (error) {
    if (error?.isConflict) {
      secureLogger.log(`[TelegramBot] Idempotent batch duplicate skipped (update_id=${updateId}) for user ${uid}`);
      return { ok: true, duplicate: true, ids: [] };
    }
    secureLogger.error('[TelegramBot] addTransactionsBatch error:', error);
    return { ok: false };
  }
}

// ═══════════════════════════════════════════════════════════════

export async function sendAuthMessage(chatId, uid, text, options = {}) {
  // Hanya ambil identitas (nama/email) dan tambahkan header JIKA dipanggil di Grup (chatId negatif)
  if (Number(chatId) < 0) {
    let identity = 'Akun Anda';
    const db = getAdminDb();
    if (uid && db) {
      try {
        const uDoc = await db.collection('users').doc(uid).get();
        if (uDoc.exists) {
          const data = uDoc.data();
          identity = data.telegramDisplayName || (data.email ? maskEmailForGroup(data.email) : identity);
        }
      } catch (e) {
        secureLogger.warn('[TelegramBot] Failed to resolve group identity header:', e?.message || e);
      }
    }
    const isHtml = options.parseMode !== false && options.parseMode !== null;
    const prefix = isHtml ? `📧 <b>${fmt.escapeHTML(identity)}</b>\n\n` : `📧 ${identity}\n\n`;
    return sendMessage(chatId, `${prefix}${text}`, options);
  }
  
  // Di Private Chat (chatId positif), langsung kirim pesannya saja tanpa email
  return sendMessage(chatId, text, options);
}

// COMMAND HANDLERS
// ═══════════════════════════════════════════════════════════════

export async function handleUpdate(update, options = {}) {
  getAdminDb();
  const isChannelPost = Boolean(update.channel_post || update.edited_channel_post);
  const message = update.message || update.channel_post || update.edited_message || update.edited_channel_post;
  if (!message?.text) return;

  if (!options.preClaimed) {
    const isFresh = await claimTelegramUpdate(update);
    if (!isFresh) return;
  }

  const chatId = message.chat.id;
  const fromId = message.from?.id;
  const text = message.text.trim();
  const rawFromUsername = message.from?.username || null;
  const username = rawFromUsername || message.from?.first_name || message.chat?.title || null;
  const txOpts = {
    updateId: update?.update_id ?? null,
    docId: (update?.update_id !== undefined && update?.update_id !== null) ? `tg_${update.update_id}` : null
  };

  const rawCommandPart = text.split(/\s+/)[0].split('@')[0];
  const commandPart = rawCommandPart.toLowerCase();
  const args = text.split(/\s+/).slice(1);

  if (commandPart !== '/start') {
    await sendTyping(chatId);
  }

  try {
    switch (commandPart) {
      case '/start': return handleStart(chatId);
      case '/help':
      case '/bantuan': return handleHelp(chatId);
      case '/link': return handleLink(chatId, fromId, args, username, { rawFromUsername });
      case '/unlink': return withAuth(chatId, fromId, (uid) => handleUnlink(chatId, fromId, uid), { requireWrite: true, isChannelPost });
      case '/status': return handleStatus(chatId, fromId);
      case '/portfolio':
      case '/portofolio': return withAuth(chatId, fromId, (uid) => handlePortfolio(chatId, uid));
      case '/saham':
      case '/stocks':
      case '/stock': return withAuth(chatId, fromId, (uid) => handleStocks(chatId, uid));
      case '/crypto': return withAuth(chatId, fromId, (uid) => handleCrypto(chatId, uid));
      case '/emas':
      case '/gold': return withAuth(chatId, fromId, (uid) => handleGold(chatId, uid));
      case '/cash': return withAuth(chatId, fromId, (uid) => handleCash(chatId, uid));
      case '/beli':
      case '/buy': return withAuth(chatId, fromId, (uid) => handleBuy(chatId, uid, args, txOpts), { requireWrite: true, isChannelPost });
      case '/jual':
      case '/sell': return withAuth(chatId, fromId, (uid) => handleSell(chatId, uid, args, txOpts), { requireWrite: true, isChannelPost });
      case '/addcash': return withAuth(chatId, fromId, (uid) => handleAddCash(chatId, uid, args, txOpts), { requireWrite: true, isChannelPost });
      case '/setcash': return withAuth(chatId, fromId, (uid) => handleSetCash(chatId, uid, args, txOpts), { requireWrite: true, isChannelPost });
      case '/addgold': return withAuth(chatId, fromId, (uid) => handleAddGold(chatId, uid, args, txOpts), { requireWrite: true, isChannelPost });
      case '/setname': return withAuth(chatId, fromId, (uid) => handleSetName(chatId, uid, args), { requireWrite: true, isChannelPost });
      case '/harga':
      case '/price': return handlePrice(chatId, args);
      case '/hargaporto':
      case '/prices': return withAuth(chatId, fromId, (uid) => handlePrices(chatId, uid));
      case '/riwayat':
      case '/history': return withAuth(chatId, fromId, (uid) => handleHistory(chatId, uid));
      case '/pnl': return withAuth(chatId, fromId, (uid) => handlePnL(chatId, uid));
      case '/porto': return withAuth(chatId, fromId, (uid) => handlePorto(chatId, uid));
      case '/hapus':
      case '/delete': return withAuth(chatId, fromId, (uid) => handleDeleteAsset(chatId, uid, args, txOpts), { requireWrite: true, isChannelPost });
      case '/autopilot': {
        const autoAction = args[0]?.toLowerCase();
        const autoRequireWrite = autoAction === 'on' || autoAction === 'off';
        return withAuth(chatId, fromId, (uid) => handleAutopilot(chatId, uid, args), { requireWrite: autoRequireWrite, isChannelPost });
      }
      default:
        // Handle dynamic /del_TXID and /edit_TXID commands (preserve exact Firestore doc ID casing!)
        if (commandPart.startsWith('/del_')) {
          const txId = rawCommandPart.slice(5);
          return withAuth(chatId, fromId, (uid) => handleDeleteTx(chatId, uid, txId), { requireWrite: true, isChannelPost });
        }
        if (commandPart.startsWith('/edit_')) {
          const txId = rawCommandPart.slice(6);
          return withAuth(chatId, fromId, (uid) => handleEditPrompt(chatId, uid, txId), { requireWrite: true, isChannelPost });
        }
        if (commandPart === '/edit') {
          return withAuth(chatId, fromId, (uid) => handleEditTx(chatId, uid, args), { requireWrite: true, isChannelPost });
        }
        
        if (!text.startsWith('/')) return;
        return sendMessage(chatId, `❓ Perintah <b>${fmt.escapeHTML(commandPart)}</b> tidak dikenal.\n\nKetik /help untuk daftar perintah.`);
    }
  } catch (error) {
    secureLogger.error(`[TelegramBot] Error handling command ${commandPart}:`, error);
    return sendMessage(chatId, fmt.errorMessage('Terjadi kesalahan internal. Coba lagi nanti.'));
  }
}

export async function withAuth(chatId, fromId, handler, { requireWrite = false, isChannelPost = false } = {}) {
  const isGroup = Number(chatId) < 0;
  const [fromLink, roomLink] = await Promise.all([
    fromId ? getLinkRecord(fromId) : Promise.resolve(null),
    getLinkRecord(chatId)
  ]);

  const fromUid = fromLink?.uid || null;
  const roomUid = roomLink?.uid || null;

  if (!requireWrite) {
    const uid = isGroup ? (roomUid || fromUid) : (fromUid || roomUid);
    if (!uid) return sendMessage(chatId, fmt.notLinkedMessage());
    return handler(uid);
  }

  // Write / Admin commands: STRICT owner authorization (fail closed in groups/channels)
  const targetUid = isGroup ? (roomUid || fromUid) : (fromUid || roomUid);
  if (!targetUid) return sendMessage(chatId, fmt.notLinkedMessage());

  if (isGroup) {
    if (isChannelPost || !fromId) {
      return sendMessage(chatId, '❌ <b>Akses Ditolak (Mode Pantau / Read-Only)</b>\n\nPerintah tambah, ubah, atau hapus data tidak diizinkan dari channel/pengirim anonim. Gunakan chat pribadi dengan bot.');
    }
    const isVerifiedOwner = Boolean(
      (fromUid && fromUid === targetUid) ||
      (roomLink?.linkedBy && String(fromId) === String(roomLink.linkedBy))
    );
    if (!isVerifiedOwner) {
      return sendMessage(
        chatId,
        '❌ <b>Akses Ditolak (Mode Pantau / Read-Only)</b>\n\nDi grup, hanya pemilik portofolio yang dapat menambah, mengubah, atau menghapus data.\n\n💡 Anggota grup tetap dapat memantau lewat <code>/porto</code>, <code>/pnl</code>, dan <code>/portfolio</code>.'
      );
    }
  }

  const mutKey = `mut:${fromId || chatId}`;
  if (!mutationRateLimiter.isAllowed(mutKey)) {
    return sendMessage(chatId, '⏳ Terlalu banyak perintah ubah data. Tunggu beberapa detik sebelum mencoba lagi.');
  }

  return handler(targetUid);
}

// ── Individual Command Handlers ──────────────────────────────

async function handleStart(chatId) {
  return sendMessage(chatId, fmt.welcomeMessage());
}

async function handleHelp(chatId) {
  return sendMessage(chatId, fmt.helpMessage());
}

async function handleLink(chatId, fromId, args, username, options = {}) {
  const isGroup = Number(chatId) < 0;

  if (args.length === 0) {
    return sendMessage(chatId, `
🔗 <b>Hubungkan Akun ${isGroup ? 'Grup / Channel' : 'PortSyncro'}</b>

Untuk menghubungkan akun, kamu perlu kode verifikasi dari web app.

<b>Langkah:</b>
1. Buka web PortSyncro → Settings ⚙️
2. Klik "Link Telegram"
3. Salin kode 6 digit
4. Kirim lewat <b>chat pribadi bot</b> terlebih dulu (aman): <code>/link KODE</code>
${isGroup ? '\n⚠️ <i>Jangan bagikan kode di grup umum jika belum dikunci ke @username Anda.</i>' : ''}

<i>💡 Tip: Akun Anda bisa aktif ganda (di private chat bot dan mode pantau di grup).</i>
<i>Kode berlaku selama 10 menit.</i>
    `.trim());
  }

  const code = args[0].toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) {
    return sendMessage(chatId, '❌ Format kode tidak valid. Kode harus 6 karakter alfanumerik.\n\nContoh: <code>/link ABC123</code>');
  }

  const result = await linkAccount(chatId, fromId, code, username, { rawFromUsername: options.rawFromUsername });
  if (result.success) {
    const safeEmail = fmt.escapeHTML(result.email || '');
    const successMsg = result.isGroup
      ? `✅ <b>Grup / Channel Berhasil Dihubungkan ke Akun!</b>\n\n📧 Akun: <b>${safeEmail}</b>\n👀 Anggota grup dapat memantau portfolio via <code>/porto</code>, <code>/pnl</code>, <code>/portfolio</code> (mode baca / read-only).\n🔒 Hanya pemilik akun yang dapat menambah/mengubah/menghapus data.\n\n💡 Chat pribadi Anda dengan bot tetap aktif secara bersamaan.`
      : fmt.linkSuccess(result.email);
    return sendMessage(chatId, successMsg);
  } else {
    return sendMessage(chatId, `❌ ${result.error}`);
  }
}

async function handleUnlink(chatId, fromId, uid) {
  const success = await unlinkAccount(chatId, fromId, uid);
  const isGroup = Number(chatId) < 0;
  
  if (success) {
    return sendMessage(
      chatId,
      isGroup
        ? '✅ Grup ini berhasil diputuskan dari PortSyncro.\n\nChat pribadi Anda tetap aktif. Gunakan /link KODE di grup untuk menghubungkan kembali.'
        : '✅ Akun Telegram berhasil diputuskan dari PortSyncro.\n\nGunakan /link KODE untuk menghubungkan kembali.'
    );
  }
  return sendMessage(chatId, '❌ Gagal memutuskan koneksi akun. Coba lagi nanti.');
}

function maskEmailForGroup(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return 'Akun Terhubung';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `**@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(6, local.length - 2))}@${domain}`;
}

async function handleStatus(chatId, fromId) {
  const isGroup = Number(chatId) < 0;
  const [fromUid, roomUid] = await Promise.all([
    fromId ? getLinkedUid(fromId) : Promise.resolve(null),
    chatId ? getLinkedUid(chatId) : Promise.resolve(null)
  ]);
  // In a group chat, always resolve to the room's linked account first so another member's private email is never leaked
  const uid = isGroup ? (roomUid || fromUid) : (fromUid || roomUid);

  if (!uid) {
    return sendMessage(chatId, '🔗 Status: <b>Tidak terhubung</b>\n\nGunakan /link KODE untuk menghubungkan akun.');
  }
  const db = getAdminDb();
  if (!db) return sendMessage(chatId, fmt.errorMessage('Database not available'));
  try {
    const userDoc = await db.collection('users').doc(uid).get();
    const autopilotDoc = await db.collection('telegram_autopilot').doc(uid).get();
    
    const userData = userDoc.exists ? userDoc.data() : {};
    const autoData = autopilotDoc.exists ? autopilotDoc.data() : {};
    const displayedIdentity = isGroup
      ? (userData.telegramDisplayName || maskEmailForGroup(userData.email))
      : (userData.email || 'Unknown');

    let msg = `🔗 <b>Status PortSyncro</b>\n`;
    msg += `━━━━━━━━━━━━━━━━━━━━\n\n`;
    msg += `📧 <b>${isGroup ? 'Pemilik' : 'Email'}:</b> <code>${fmt.escapeHTML(displayedIdentity)}</code>\n`;
    msg += `👤 <b>Nama:</b> <code>${fmt.escapeHTML(userData.telegramDisplayName || 'Default')}</code>\n`;
    msg += `💬 <b>Ruang Chat:</b> ${isGroup ? '👥 Grup / Channel (Pantau Read-Only + Dual-Mode)' : '👤 Private Chat Bot'}\n`;
    msg += `⚙️ <b>Autopilot:</b> ${autoData.enabled ? '✅ AKTIF' : '⏹ NONAKTIF'}\n`;
    
    if (autoData.lastSentAt) {
      msg += `📅 <b>Terakhir Kirim:</b> ${autoData.lastSentAt.replace('T', ' ')}\n`;
    }

    return sendMessage(chatId, msg);
  } catch (error) {
    secureLogger.error('[TelegramBot] handleStatus error:', error);
    return sendMessage(chatId, `🔗 Status: <b>Terhubung</b> ✅\n🆔 UID: <code>${uid.substring(0, 8)}...</code>`);
  }
}

/**
 * /portfolio — NOW rebuilds from transactions + live prices (same as website)
 */
async function handlePortfolio(chatId, uid) {
  const { assets, prices, exchangeRate } = await getFullPortfolio(uid);
  return sendAuthMessage(chatId, uid, fmt.portfolioSummary(assets, exchangeRate, prices));
}

async function handleStocks(chatId, uid) {
  const { assets, exchangeRate } = await getFullPortfolio(uid);
  return sendAuthMessage(chatId, uid, fmt.stockList(assets?.stocks, exchangeRate));
}

async function handleCrypto(chatId, uid) {
  const { assets, exchangeRate } = await getFullPortfolio(uid);
  return sendAuthMessage(chatId, uid, fmt.cryptoList(assets?.crypto, exchangeRate));
}

async function handleGold(chatId, uid) {
  const { assets } = await getFullPortfolio(uid);
  return sendAuthMessage(chatId, uid, fmt.goldList(assets?.gold));
}

async function handleCash(chatId, uid) {
  const { assets, exchangeRate } = await getFullPortfolio(uid);
  return sendAuthMessage(chatId, uid, fmt.cashList(assets?.cash, exchangeRate));
}

/**
 * /buy — Now includes valueIDR/valueUSD for proper website sync
 */
async function handleBuy(chatId, uid, args, txOpts = {}) {
  if (args.length < 4) {
    return sendAuthMessage(chatId, uid, `
📝 <b>Format Buy:</b>

<b>Saham IDX:</b>
<code>/buy stock BBCA 10 8500</code>
→ Beli 10 lot BBCA @Rp8.500

<b>Saham US:</b>
<code>/buy stock AAPL 5 190 US</code>
→ Beli 5 share AAPL @$190

<b>Crypto:</b>
<code>/buy crypto BTC 0.5 65000</code>
→ Beli 0.5 BTC @$65.000
    `.trim());
  }

  const assetType = args[0].toLowerCase();
  const ticker = args[1].toUpperCase();
  const isUS = args[4]?.toUpperCase() === 'US';
  const isDecimalAsset = assetType === 'crypto' || isUS;
  const amount = parseBotNumber(args[2], { preferDecimalDot: isDecimalAsset });
  const price = parseBotNumber(args[3], { preferDecimalDot: isDecimalAsset });

  if (!/^[A-Z0-9^._-]{1,25}$/.test(ticker)) return sendMessage(chatId, '❌ Format kode aset tidak valid.');
  if (amount === null || amount <= 0) return sendMessage(chatId, '❌ Jumlah harus angka positif yang valid (maks. 100 triliun).');
  if (price === null || price <= 0) return sendMessage(chatId, '❌ Harga harus angka positif yang valid (maks. 100 triliun).');
  if ((assetType === 'stock' || assetType === 'saham') && !isUS && (!Number.isInteger(amount) || String(args[2]).includes(','))) {
    return sendMessage(chatId, '❌ Saham IDX wajib dalam lot bilangan bulat (integer).');
  }

  // Fetch live exchange rate for valueIDR/valueUSD calculation
  const rawRate = await getLiveExchangeRate(uid);
  const exchangeRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 0;

  let transaction = {};

  if (assetType === 'stock' || assetType === 'saham') {
    const market = isUS ? 'US' : 'IDX';
    const shares = isUS ? amount : amount * 100;
    const totalValue = shares * price;
    if (!Number.isFinite(totalValue)) return sendMessage(chatId, '❌ Total nilai transaksi melebihi batas aman perhitungan.');

    transaction = {
      assetType: 'stock', type: 'buy',
      ticker, amount: shares, price,
      market, currency: isUS ? 'USD' : 'IDR',
      totalValue,
      // SYNC: Include valueIDR/valueUSD like website does
      valueIDR: isUS ? totalValue * exchangeRate : totalValue,
      valueUSD: isUS ? totalValue : (exchangeRate > 0 ? totalValue / exchangeRate : 0),
    };
  } else if (assetType === 'crypto') {
    const totalValue = amount * price;
    if (!Number.isFinite(totalValue)) return sendMessage(chatId, '❌ Total nilai transaksi melebihi batas aman perhitungan.');
    transaction = {
      assetType: 'crypto', type: 'buy',
      symbol: ticker, ticker,
      amount, price,
      currency: 'USD',
      totalValue,
      valueIDR: totalValue * exchangeRate,
      valueUSD: totalValue,
    };
  } else {
    return sendMessage(chatId, '❌ Tipe aset harus <b>stock</b> atau <b>crypto</b>.\n\nContoh: /buy stock BBCA 10 8500');
  }

  const txId = await addTransaction(uid, transaction, { docId: txOpts.docId });
  if (!txId) return sendMessage(chatId, fmt.errorMessage('Gagal menyimpan transaksi'));

  return sendMessage(chatId, fmt.transactionConfirmation('buy', {
    ...transaction,
    assetType: transaction.assetType,
    ticker: transaction.ticker || transaction.symbol,
    symbol: transaction.symbol || transaction.ticker,
  }));
}

async function handleSell(chatId, uid, args, txOpts = {}) {
  if (args.length < 4) {
    return sendAuthMessage(chatId, uid, `
📝 <b>Format Sell:</b>

<b>Saham IDX:</b>
<code>/sell stock BBCA 5 9000</code>
→ Jual 5 lot BBCA @Rp9.000

<b>Saham US:</b>
<code>/sell stock AAPL 3 200 US</code>
→ Jual 3 share AAPL @$200

<b>Crypto:</b>
<code>/sell crypto BTC 0.1 70000</code>
→ Jual 0.1 BTC @$70.000
    `.trim());
  }

  const assetType = args[0].toLowerCase();
  const ticker = args[1].toUpperCase();
  const isUS = args[4]?.toUpperCase() === 'US';
  const isDecimalAsset = assetType === 'crypto' || isUS;
  const amount = parseBotNumber(args[2], { preferDecimalDot: isDecimalAsset });
  const price = parseBotNumber(args[3], { preferDecimalDot: isDecimalAsset });

  if (!/^[A-Z0-9^._-]{1,25}$/.test(ticker)) return sendMessage(chatId, '❌ Format kode aset tidak valid.');
  if (amount === null || amount <= 0) return sendMessage(chatId, '❌ Jumlah harus angka positif yang valid (maks. 100 triliun).');
  if (price === null || price <= 0) return sendMessage(chatId, '❌ Harga harus angka positif yang valid (maks. 100 triliun).');
  if ((assetType === 'stock' || assetType === 'saham') && !isUS && (!Number.isInteger(amount) || String(args[2]).includes(','))) {
    return sendMessage(chatId, '❌ Penjualan saham IDX wajib dalam lot bilangan bulat (integer).');
  }

  const rawRate = await getLiveExchangeRate(uid);
  const exchangeRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 0;
  const transactions = await getAllUserTransactions(uid);
  const assets = rebuildAssetsFromTransactions(transactions, {}, exchangeRate);

  const txBatch = [];
  let summaryTx = null;

  if (assetType === 'stock' || assetType === 'saham') {
    const market = isUS ? 'US' : 'IDX';
    const shares = isUS ? amount : amount * 100;
    const totalValue = shares * price;

    // Validate holdings and sync sell across specific broker(s) matching website grouping
    const stocks = assets?.stocks || [];
    const matchingStocks = stocks.filter(s => s.ticker === ticker && s.market === market);
    const totalCurrentShares = matchingStocks.reduce((sum, s) => sum + (s.market === 'US' ? s.lots : s.lots * 100), 0);

    if (totalCurrentShares === 0) {
      return sendMessage(chatId, `❌ Penjualan gagal. Anda tidak memiliki aset <b>${fmt.escapeHTML(ticker)}</b> di pasar <b>${fmt.escapeHTML(market)}</b>.`);
    }

    if (totalCurrentShares < shares) {
      const currentUnit = isUS ? 'share' : 'lot';
      const currentAmountFormatted = isUS ? totalCurrentShares : (totalCurrentShares / 100);
      return sendMessage(chatId, `❌ Penjualan gagal. Saldo kepemilikan <b>${fmt.escapeHTML(ticker)}</b> (${fmt.escapeHTML(market)}) Anda saat ini: <b>${currentAmountFormatted} ${currentUnit}</b>. Anda mencoba menjual <b>${amount} ${currentUnit}</b>.`);
    }

    let remainingShares = shares;
    for (const holding of matchingStocks) {
      if (remainingShares <= 0) break;
      const holdingShares = market === 'US' ? holding.lots : holding.lots * 100;
      const takeShares = Math.min(remainingShares, holdingShares);
      if (takeShares <= 0) continue;
      const chunkValue = takeShares * price;
      txBatch.push({
        assetType: 'stock', type: 'sell',
        ticker, amount: takeShares, price,
        market, currency: isUS ? 'USD' : 'IDR',
        broker: holding.broker || null,
        totalValue: chunkValue,
        valueIDR: isUS ? chunkValue * exchangeRate : chunkValue,
        valueUSD: isUS ? chunkValue : (exchangeRate > 0 ? chunkValue / exchangeRate : 0),
      });
      remainingShares -= takeShares;
    }

    summaryTx = {
      assetType: 'stock', type: 'sell',
      ticker, amount: shares, price,
      market, currency: isUS ? 'USD' : 'IDR',
      totalValue,
    };
  } else if (assetType === 'crypto') {
    const totalValue = amount * price;

    // Validate total holdings across all exchanges and allocate across matching exchanges
    const cryptoList = assets?.crypto || [];
    const matchingCryptos = cryptoList.filter(c => c.symbol === ticker);
    const totalCurrentAmount = matchingCryptos.reduce((sum, c) => sum + (parseFloat(c.amount) || 0), 0);

    if (totalCurrentAmount === 0) {
      return sendMessage(chatId, `❌ Penjualan gagal. Anda tidak memiliki aset <b>${fmt.escapeHTML(ticker)}</b>.`);
    }

    if (totalCurrentAmount - amount < -1e-9) {
      return sendMessage(chatId, `❌ Penjualan gagal. Saldo kepemilikan <b>${fmt.escapeHTML(ticker)}</b> Anda saat ini: <b>${totalCurrentAmount}</b>. Anda mencoba menjual <b>${amount}</b>.`);
    }

    let remainingAmount = amount;
    for (const holding of matchingCryptos) {
      if (remainingAmount <= 1e-9) break;
      const holdingAmt = parseFloat(holding.amount) || 0;
      const takeAmt = Math.min(remainingAmount, holdingAmt);
      if (takeAmt <= 1e-9) continue;
      const chunkValue = takeAmt * price;
      txBatch.push({
        assetType: 'crypto', type: 'sell',
        symbol: ticker, ticker,
        amount: takeAmt, price,
        currency: 'USD',
        exchange: holding.exchange || null,
        totalValue: chunkValue,
        valueIDR: chunkValue * exchangeRate,
        valueUSD: chunkValue,
      });
      remainingAmount -= takeAmt;
    }

    summaryTx = {
      assetType: 'crypto', type: 'sell',
      symbol: ticker, ticker,
      amount, price,
      currency: 'USD',
      totalValue,
    };
  } else {
    return sendMessage(chatId, '❌ Tipe aset harus <b>stock</b> atau <b>crypto</b>.');
  }

  const batchResult = await addTransactionsBatch(uid, txBatch, { updateId: txOpts.updateId });
  if (!batchResult.ok) return sendMessage(chatId, fmt.errorMessage('Gagal menyimpan transaksi penjualan secara atomik'));

  return sendMessage(chatId, fmt.transactionConfirmation('sell', {
    ...summaryTx,
    assetType: summaryTx.assetType,
    ticker: summaryTx.ticker || summaryTx.symbol,
    symbol: summaryTx.symbol || summaryTx.ticker,
  }));
}

async function handleAddCash(chatId, uid, args, txOpts = {}) {
  if (args.length < 2) {
    return sendAuthMessage(chatId, uid, `
📝 <b>Format Add Cash:</b>

<code>/addcash BCA 5000000</code>
→ Tambah Rp5.000.000 ke BCA

<code>/addcash GOPAY 1000000</code>
→ Tambah Rp1.000.000 ke GoPay
    `.trim());
  }

  // Last argument is always the amount, everything before is the bank name
  const bankName = args.slice(0, -1).join(' ').toUpperCase().trim();
  if (!bankName || bankName.length > 40) return sendMessage(chatId, '❌ Nama bank/dompet tidak valid (maksimal 40 karakter).');
  const amount = parseBotNumber(args[args.length - 1], { preferDecimalDot: false });

  if (amount === null || amount <= 0) return sendMessage(chatId, '❌ Jumlah harus angka positif yang valid (maks. 100 triliun).');

  const transaction = {
    assetType: 'cash', type: 'buy',
    ticker: bankName, amount, price: 1,
    currency: 'IDR', totalValue: amount,
    valueIDR: amount,
    valueUSD: 0,
  };

  const txId = await addTransaction(uid, transaction, { docId: txOpts.docId });
  if (!txId) return sendMessage(chatId, fmt.errorMessage('Gagal menyimpan transaksi'));

  return sendMessage(chatId, fmt.transactionConfirmation('buy', {
    assetType: 'cash', ticker: bankName, amount,
  }));
}

async function handleSetCash(chatId, uid, args, txOpts = {}) {
  if (args.length < 2) {
    return sendMessage(chatId, '❌ Format salah.\nGunakan: <code>/setcash BANK JUMLAH</code>\nContoh: <code>/setcash MYBCA 1100000</code>\nContoh: <code>/setcash BLU BCA 1.225.000</code>');
  }

  // Last argument is always the amount, everything before is the bank name
  const bank = args.slice(0, -1).join(' ').toUpperCase().trim();
  if (!bank || bank.length > 40) {
    return sendMessage(chatId, '❌ Nama bank/dompet tidak valid (maksimal 40 karakter).');
  }
  const targetAmount = parseBotNumber(args[args.length - 1], { preferDecimalDot: false, allowZero: true });

  if (targetAmount === null || targetAmount < 0) {
    return sendMessage(chatId, '❌ Jumlah saldo harus berupa angka positif/nol yang valid (maks. 100 triliun).');
  }

  // 1. Fetch current cash balance
  const portfolio = await getFullPortfolio(uid);
  const currentAsset = portfolio.assets?.cash?.find(c => c.ticker === bank);
  const currentAmount = currentAsset ? parseFloat(currentAsset.amount) : 0;

  const diff = targetAmount - currentAmount;
  const safeBankHTML = fmt.escapeHTML(bank);

  if (Math.abs(diff) < 0.01) {
    return sendMessage(chatId, `ℹ️ Saldo <b>${safeBankHTML}</b> sudah bernilai sama (Rp${targetAmount.toLocaleString('id-ID')}), tidak ada perubahan disimpan.`);
  }

  const type = diff > 0 ? 'buy' : 'sell';
  const amount = Math.abs(diff);

  const transaction = {
    type,
    assetType: 'cash',
    ticker: bank,
    amount,
    price: 1,
    totalValue: amount,
    valueIDR: amount,
    valueUSD: portfolio.exchangeRate && portfolio.exchangeRate > 0 ? amount / portfolio.exchangeRate : 0,
    timestamp: new Date().toISOString(),
    currency: 'IDR',
    date: new Date().toLocaleString('id-ID', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }),
    status: 'completed',
    description: 'Manual Balance Correction (Set Cash)',
    source: 'telegram'
  };

  const txId = await addTransaction(uid, transaction, { docId: txOpts.docId });
  if (!txId) return sendMessage(chatId, fmt.errorMessage('Gagal mengupdate saldo bank.'));

  let msg = `💵 <b>Saldo Diperbarui!</b>\n`;
  msg += `━━━━━━━━━━━━━━━━━━━━\n\n`;
  msg += `🏦 <b>${safeBankHTML}</b>\n`;
  msg += `   Saldo Baru: <b>Rp${targetAmount.toLocaleString('id-ID')}</b>\n`;
  msg += `   Koreksi: ${diff > 0 ? '+' : '-'}Rp${amount.toLocaleString('id-ID')}\n`;
  msg += `\n📱 <i>Otomatis sync ke web app!</i>`;

  return sendMessage(chatId, msg);
}

async function handleAddGold(chatId, uid, args, txOpts = {}) {
  if (args.length < 3) {
    return sendAuthMessage(chatId, uid, `
📝 <b>Format Add Gold:</b>

<b>Emas Digital:</b>
<code>/addgold digital 2 1500000</code>
→ Beli 2g emas digital @Rp1.500.000/g

<b>Emas Fisik:</b>
<code>/addgold physical 5 1700000 antam</code>
→ Beli 5g emas ANTAM @Rp1.700.000/g

Brand: antam, ubs, galeri24
    `.trim());
  }

  const subtype = args[0].toLowerCase();
  const grams = parseBotNumber(args[1], { preferDecimalDot: true });
  const price = parseBotNumber(args[2], { preferDecimalDot: false });
  const brand = args[3]?.toLowerCase() || 'pegadaian';

  if (!['digital', 'physical'].includes(subtype)) return sendMessage(chatId, '❌ Tipe harus <b>digital</b> atau <b>physical</b>.');
  if (grams === null || grams <= 0) return sendMessage(chatId, '❌ Berat (gram) harus angka positif yang valid (maks. 100 triliun).');
  if (price === null || price <= 0) return sendMessage(chatId, '❌ Harga harus angka positif yang valid (maks. 100 triliun).');

  const ticker = subtype === 'digital' ? 'GOLD-DIGITAL' : `GOLD-${brand.toUpperCase()}`;
  const totalValue = grams * price;
  if (!Number.isFinite(totalValue)) return sendMessage(chatId, '❌ Total nilai transaksi melebihi batas aman perhitungan.');

  // Fetch live gold price for currentPrice field
  let currentPrice = price; // Default to purchase price
  try {
    const goldPrices = await fetchGoldPrices();
    if (subtype === 'digital') {
      currentPrice = goldPrices.digital?.sellPrice || goldPrices.digital?.price || price;
    } else {
      const b = brand.toLowerCase();
      currentPrice = goldPrices.physical?.[b]?.price || goldPrices.digital?.sellPrice || price;
    }
  } catch { /* use purchase price as fallback */ }

  const transaction = {
    assetType: 'gold', type: 'buy',
    ticker, name: subtype === 'digital' ? 'Emas Digital' : `Emas ${brand.toUpperCase()}`,
    amount: grams, price,
    currentPrice, // Live price at time of purchase
    subtype, brand,
    currency: 'IDR', market: 'Gold',
    totalValue,
    valueIDR: totalValue,
    valueUSD: 0,
  };

  const txId = await addTransaction(uid, transaction, { docId: txOpts.docId });
  if (!txId) return sendMessage(chatId, fmt.errorMessage('Gagal menyimpan transaksi'));

  return sendMessage(chatId, fmt.transactionConfirmation('buy', {
    assetType: 'gold', ticker, amount: grams, price, totalValue,
  }));
}

// ═══════════════════════════════════════════════════════════════
// /hapus — Delete entire asset from portfolio
// ═══════════════════════════════════════════════════════════════

async function handleDeleteAsset(chatId, uid, args, txOpts = {}) {
  if (args.length < 2) {
    return sendAuthMessage(chatId, uid, `
🗑️ <b>Format Hapus Aset:</b>

<b>Hapus Saham:</b>
<code>/hapus stock BBCA</code>
→ Hapus semua posisi BBCA

<b>Hapus Crypto:</b>
<code>/hapus crypto BTC</code>
→ Hapus semua posisi BTC

<b>Hapus Emas:</b>
<code>/hapus gold GOLD-DIGITAL</code>
<code>/hapus gold GOLD-ANTAM</code>

<b>Hapus Cash:</b>
<code>/hapus cash BCA</code>
→ Hapus akun kas BCA

<i>⚠️ Aset akan dihapus permanen dari portofolio!</i>
    `.trim());
  }

  const assetType = args[0].toLowerCase();
  // Everything after the asset type is the ticker/symbol (supports multi-word names like "BLU BCA")
  const ticker = args.slice(1).join(' ').toUpperCase();

  // Validate asset type
  const validTypes = ['stock', 'saham', 'crypto', 'gold', 'emas', 'cash'];
  if (!validTypes.includes(assetType)) {
    return sendMessage(chatId, '❌ Tipe aset harus <b>stock</b>, <b>crypto</b>, <b>gold</b>, atau <b>cash</b>.');
  }

  // Normalize asset type
  let normalizedType = assetType;
  if (assetType === 'saham') normalizedType = 'stock';
  if (assetType === 'emas') normalizedType = 'gold';

  // Fetch current portfolio to verify asset exists (delete all matching holdings across brokers/exchanges)
  const { assets } = await getFullPortfolio(uid);
  let matchingAssets = [];
  let keyField = 'ticker';

  if (normalizedType === 'stock') {
    matchingAssets = (assets?.stocks || []).filter(s => s.ticker?.toUpperCase() === ticker);
  } else if (normalizedType === 'crypto') {
    matchingAssets = (assets?.crypto || []).filter(c => c.symbol?.toUpperCase() === ticker);
    keyField = 'symbol';
  } else if (normalizedType === 'gold') {
    matchingAssets = (assets?.gold || []).filter(g => g.ticker?.toUpperCase() === ticker);
  } else if (normalizedType === 'cash') {
    matchingAssets = (assets?.cash || []).filter(c => c.ticker?.toUpperCase() === ticker);
  }

  const safeTickerHTML = fmt.escapeHTML(ticker);

  if (matchingAssets.length === 0) {
    return sendMessage(chatId, `❌ Aset <b>${safeTickerHTML}</b> (${normalizedType}) tidak ditemukan di portofolio.\n\nKetik /portfolio untuk melihat aset yang ada.`);
  }

  const deleteBatch = [];
  for (const existingAsset of matchingAssets) {
    // Build delete transaction (same as dashboard's deleteAsset in portfolioStateManager)
    const deleteTransaction = {
      assetType: normalizedType,
      [keyField]: ticker,
      type: 'delete',
      amount: existingAsset.amount || existingAsset.lots || 0,
      price: existingAsset.currentPrice || existingAsset.avgPrice || 0,
      total: 0,
      timestamp: new Date().toISOString(),
      description: 'Asset deleted by user via Telegram',
      source: 'telegram',
      currency: existingAsset.currency || 'IDR',
      valueIDR: existingAsset.portoIDR || existingAsset.porto || 0,
      valueUSD: existingAsset.portoUSD || 0,
    };

    // Add broker/exchange info if available
    if (existingAsset.broker) deleteTransaction.broker = existingAsset.broker;
    if (existingAsset.exchange) deleteTransaction.exchange = existingAsset.exchange;

    deleteBatch.push(deleteTransaction);
  }

  const batchRes = await addTransactionsBatch(uid, deleteBatch, { updateId: txOpts.updateId });
  if (!batchRes.ok) return sendMessage(chatId, fmt.errorMessage('Gagal menghapus aset'));

  return sendMessage(chatId, `✅ <b>Aset Berhasil Dihapus!</b>\n━━━━━━━━━━━━━━━━━━━━\n\n🗑️ <b>${safeTickerHTML}</b> telah dihapus dari portofolio.\n\n📱 <i>Otomatis sync ke web app!</i>\n⏰ ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })} WIB`);
}

// ═══════════════════════════════════════════════════════════════
// FITUR EDIT & DELETE TRANSACTIONS (via Telegram /history)
// ═══════════════════════════════════════════════════════════════

async function handleDeleteTx(chatId, uid, txId) {
  const db = getAdminDb();
  if (!db) return sendAuthMessage(chatId, uid, fmt.errorMessage('Database not available'));
  if (!txId || !/^[A-Za-z0-9_-]{1,128}$/.test(txId)) {
    return sendMessage(chatId, '❌ ID transaksi tidak valid.');
  }
  
  try {
    const txRef = db.collection('users').doc(uid).collection('transactions').doc(txId);
    const doc = await txRef.get();
    if (!doc.exists) {
       return sendMessage(chatId, '❌ Transaksi tidak ditemukan atau sudah dihapus.');
    }
    const data = doc.data();
    const ticker = data.ticker || data.symbol || 'Aset';
    
    await txRef.delete();
    return sendMessage(chatId, `✅ <b>Berhasil Dihapus!</b>\n\nTransaksi <b>${fmt.escapeHTML(ticker)}</b> telah dihapus dari portofolio.\nKetik /riwayat untuk melihat riwayat terbaru.`);
  } catch (error) {
    secureLogger.error('[TelegramBot] handleDeleteTx error:', error);
    return sendMessage(chatId, fmt.errorMessage('Gagal menghapus transaksi.'));
  }
}

async function handleEditPrompt(chatId, uid, txId) {
  const db = getAdminDb();
  if (!db) return sendAuthMessage(chatId, uid, fmt.errorMessage('Database not available'));
  if (!txId || !/^[A-Za-z0-9_-]{1,128}$/.test(txId)) {
    return sendMessage(chatId, '❌ ID transaksi tidak valid.');
  }
  
  try {
    const doc = await db.collection('users').doc(uid).collection('transactions').doc(txId).get();
    if (!doc.exists) {
       return sendMessage(chatId, '❌ Transaksi tidak ditemukan atau sudah dihapus.');
    }
    const tx = doc.data();
    const ticker = tx.ticker || tx.symbol || 'Aset';
    
    // Reverse display amount logic from website (Lots vs Shares)
    let amountStr = tx.assetType === 'cash' ? tx.amount : tx.assetType === 'crypto' || tx.assetType === 'gold' ? tx.amount : tx.market === 'US' ? tx.amount : tx.amount / 100;
    
    let msg = `✏️ <b>Edit Transaksi ${fmt.escapeHTML(ticker)}</b>\n\n`;
    msg += `Salin (copy) dan edit angka pada pesan box di bawah ini, lalu kirim kembali ke bot:\n\n`;
    
    if (tx.assetType === 'cash') {
       msg += `<code>/edit ${fmt.escapeHTML(txId)} ${amountStr}</code>`;
    } else {
       msg += `<code>/edit ${fmt.escapeHTML(txId)} ${amountStr} ${tx.price}</code>`;
    }
    
    msg += `\n\n<i>Keterangan Format: /edit ID [JUMLAH_BARU] [HARGA_BARU]</i>`;
    return sendMessage(chatId, msg);
  } catch (error) {
    secureLogger.error('[TelegramBot] handleEditPrompt error:', error);
    return sendMessage(chatId, fmt.errorMessage('Gagal mengambil data transaksi.'));
  }
}

async function handleEditTx(chatId, uid, args) {
  if (args.length < 2) {
     return sendMessage(chatId, '❌ Format salah. Gunakan fungsi edit dari menu /riwayat.');
  }
  
  const txId = args[0];
  if (!txId || !/^[A-Za-z0-9_-]{1,128}$/.test(txId)) {
    return sendMessage(chatId, '❌ ID transaksi tidak valid.');
  }
  const db = getAdminDb();
  if (!db) return sendAuthMessage(chatId, uid, fmt.errorMessage('Database not available'));

  try {
    const txRef = db.collection('users').doc(uid).collection('transactions').doc(txId);
    const doc = await txRef.get();
    if (!doc.exists) {
       return sendMessage(chatId, '❌ Transaksi tidak ditemukan.');
    }

    const tx = doc.data();
    const isDecimalAsset = tx.assetType === 'crypto' || tx.assetType === 'gold' || tx.market === 'US';
    const isUSDPrice = tx.assetType === 'crypto' || tx.market === 'US';
    const newAmount = parseBotNumber(args[1], { preferDecimalDot: isDecimalAsset });
    const newPrice = args[2] ? parseBotNumber(args[2], { preferDecimalDot: isUSDPrice }) : null;

    if (newAmount === null || newAmount <= 0) return sendMessage(chatId, '❌ Jumlah harus angka positif yang valid (maks. 100 triliun).');
    if (args[2] && (newPrice === null || newPrice <= 0)) return sendMessage(chatId, '❌ Harga harus angka positif yang valid (maks. 100 triliun).');

    let updates = {};
    
    if (tx.assetType === 'cash') {
       updates.amount = newAmount;
       updates.totalValue = newAmount;
       updates.valueIDR = newAmount;
    } else {
       if (!newPrice) return sendMessage(chatId, '❌ Harga (PRICE) diperlukan untuk tipe aset ini.');
       
       let finalAmount = newAmount;
       if (tx.assetType === 'stock' && tx.market !== 'US') {
          finalAmount = newAmount * 100; // lots to shares conversion
       }
       
       updates.amount = finalAmount;
       updates.price = newPrice;
       updates.totalValue = finalAmount * newPrice;
       if (!Number.isFinite(updates.totalValue)) return sendMessage(chatId, '❌ Total nilai transaksi melebihi batas aman perhitungan.');
       
       // valueIDR and valueUSD scaling based on original ratios (or live rate when missing)
       const hasValidTotal = Number.isFinite(tx.totalValue) && tx.totalValue > 0;
       const oldRatioIDR = hasValidTotal && Number.isFinite(tx.valueIDR) ? (tx.valueIDR / tx.totalValue) : null;
       const oldRatioUSD = hasValidTotal && Number.isFinite(tx.valueUSD) ? (tx.valueUSD / tx.totalValue) : null;
       const fallbackRate = (!oldRatioIDR || !oldRatioUSD) ? await getLiveExchangeRate(uid) : null;
       const validRate = Number.isFinite(fallbackRate) && fallbackRate > 0 ? fallbackRate : 0;

       updates.valueIDR = updates.totalValue * (oldRatioIDR || (tx.currency === 'IDR' ? 1 : validRate));
       updates.valueUSD = updates.totalValue * (oldRatioUSD || (tx.currency === 'USD' ? 1 : (validRate > 0 ? 1 / validRate : 0)));
    }
    
    await txRef.update(updates);
    
    const ticker = tx.ticker || tx.symbol || 'Aset';
    return sendMessage(chatId, `✅ <b>Berhasil Diedit!</b>\n\nTransaksi <b>${fmt.escapeHTML(ticker)}</b> telah diperbarui.\nJumlah: ${newAmount}${newPrice ? `\nHarga: ${newPrice}` : ''}`);
  } catch (error) {
    secureLogger.error('[TelegramBot] handleEditTx error:', error);
    return sendMessage(chatId, fmt.errorMessage('Gagal mengedit transaksi.'));
  }
}

// ═══════════════════════════════════════════════════════════════
// /setname — Ganti identitas/header email di grup
// ═══════════════════════════════════════════════════════════════

async function handleSetName(chatId, uid, args) {
  if (args.length === 0) {
    return sendAuthMessage(chatId, uid, fmt.errorMessage('Format salah.\nGunakan: /setname [Nama Baru]\n\nAtau: /setname reset (Kembali ke Email default)'));
  }

  const rawName = args.join(' ');
  const db = getAdminDb();
  if (!db) return sendAuthMessage(chatId, uid, fmt.errorMessage('Database timeout.'));

  try {
    if (rawName.toLowerCase() === 'reset') {
      await db.collection('users').doc(uid).update({
        telegramDisplayName: FieldValue.delete()
      });
      return sendMessage(chatId, `✅ Identitas berhasil di-reset. Akan menggunakan Email kamu kembali.`);
    }

    // Sanitize: strip HTML tags and escape special chars to prevent injection
    const sanitizedName = rawName.replace(/[<>&"']/g, '').trim();

    if (!sanitizedName || sanitizedName.length === 0) {
      return sendAuthMessage(chatId, uid, fmt.errorMessage('Nama tidak valid. Gunakan huruf dan angka saja.'));
    }

    if (sanitizedName.length > 25) {
      return sendAuthMessage(chatId, uid, fmt.errorMessage('Maksimal nama adalah 25 karakter.'));
    }

    await db.collection('users').doc(uid).update({
      telegramDisplayName: sanitizedName
    });

    return sendMessage(chatId, `✅ Identitas berhasil diubah menjadi: <b>${fmt.escapeHTML(sanitizedName)}</b>.\n\nSistem akan menggunakan identitas ini sebagai header di grup alih-alih menampilkan email aslimu.`);
  } catch (error) {
    secureLogger.error('[TelegramBot] handleSetName error:', error);
    return sendAuthMessage(chatId, uid, fmt.errorMessage('Gagal merubah identitas.'));
  }
}

async function handlePrice(chatId, args) {
  if (args.length === 0) {
    return sendMessage(chatId, `
📝 <b>Format Price:</b>

<code>/price BBCA</code> — Harga saham BBCA
<code>/price BTC</code> — Harga Bitcoin
<code>/price gold</code> — Harga emas hari ini
    `.trim());
  }

  const ticker = args[0].toUpperCase().trim();
  if (!/^[A-Z0-9^._-]{1,20}$/.test(ticker)) {
    return sendMessage(chatId, '❌ Format kode ticker tidak valid.');
  }

  if (ticker === 'GOLD' || ticker === 'EMAS') {
    try {
      const goldPrices = await fetchGoldPrices();
      return sendMessage(chatId, fmt.goldPriceInfo(goldPrices));
    } catch (error) {
      return sendMessage(chatId, fmt.errorMessage('Gagal mengambil harga emas'));
    }
  }

  const cryptoSymbols = ['BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'ADA', 'DOT', 'DOGE', 'AVAX', 'MATIC',
    'LINK', 'UNI', 'ATOM', 'LTC', 'NEAR', 'FTM', 'ALGO', 'ICP', 'FIL', 'SAND',
    'MANA', 'AXS', 'SHIB', 'APE', 'OP', 'ARB', 'SUI', 'SEI', 'TIA', 'PAXG'];

  const isCrypto = cryptoSymbols.includes(ticker) || ticker.length <= 5;

  try {
    const [cryptoResult, stockResult] = await Promise.allSettled([
      isCrypto ? fetchCryptoPrices([ticker]) : Promise.resolve({}),
      fetchStockPrices([ticker.includes('.') ? ticker : `${ticker}.JK`])
    ]);

    const cryptoData = cryptoResult.status === 'fulfilled' ? cryptoResult.value : {};
    const stockData = stockResult.status === 'fulfilled' ? stockResult.value : {};

    if (cryptoData[ticker]?.price) return sendMessage(chatId, fmt.priceInfo(ticker, cryptoData[ticker]));

    const stockTicker = ticker.includes('.') ? ticker : `${ticker}.JK`;
    if (stockData[stockTicker]?.price) return sendMessage(chatId, fmt.priceInfo(ticker, stockData[stockTicker]));
    if (stockData[ticker]?.price) return sendMessage(chatId, fmt.priceInfo(ticker, stockData[ticker]));

    const usResult = await fetchStockPrices([ticker]);
    if (usResult[ticker]?.price) return sendMessage(chatId, fmt.priceInfo(ticker, usResult[ticker]));

    return sendMessage(chatId, `❌ Harga untuk <b>${fmt.escapeHTML(ticker)}</b> tidak ditemukan.\n\nPastikan kode ticker benar. Contoh:\n• Saham IDX: BBCA, TLKM, BMRI\n• Saham US: AAPL, GOOGL, MSFT\n• Crypto: BTC, ETH, SOL`);
  } catch (error) {
    secureLogger.error('[TelegramBot] Price fetch error:', error);
    return sendMessage(chatId, fmt.errorMessage('Gagal mengambil data harga'));
  }
}

async function handlePrices(chatId, uid) {
  try {
    const { assets, prices, exchangeRate } = await getFullPortfolio(uid);
    return sendAuthMessage(chatId, uid, fmt.portfolioPrices(assets, prices, exchangeRate));
  } catch (error) {
    secureLogger.error('[TelegramBot] handlePrices error:', error);
    return sendMessage(chatId, fmt.errorMessage('Gagal memuat harga portfolio'));
  }
}

async function handleHistory(chatId, uid) {
  const transactions = await getRecentTransactions(uid, 10);
  return sendAuthMessage(chatId, uid, fmt.transactionHistory(transactions));
}

async function handlePnL(chatId, uid) {
  const { assets, prices, exchangeRate } = await getFullPortfolio(uid);
  return sendAuthMessage(chatId, uid, fmt.pnlSummary(assets, exchangeRate, prices));
}

// ═══════════════════════════════════════════════════════════════
// CALLBACK QUERY HANDLER (for inline keyboard buttons)
// ═══════════════════════════════════════════════════════════════

export async function handleCallbackQuery(callbackQuery) {
  getAdminDb();
  const chatId = callbackQuery.message?.chat?.id;
  const fromId = callbackQuery.from?.id;
  const data = callbackQuery.data;
  if (!chatId || !data) return;

  const api = getTelegramApi();
  if (api) {
    try {
      await telegramPost(api, 'answerCallbackQuery', { callback_query_id: callbackQuery.id }, 5000);
    } catch { /* ignore */ }
  }

  const isGroup = Number(chatId) < 0;
  const [fromUid, roomUid] = await Promise.all([
    fromId ? getLinkedUid(fromId) : Promise.resolve(null),
    chatId ? getLinkedUid(chatId) : Promise.resolve(null)
  ]);
  const uid = isGroup ? (roomUid || fromUid) : (fromUid || roomUid);
  if (!uid) return sendMessage(chatId, fmt.notLinkedMessage());

  if (data === 'portfolio') return handlePortfolio(chatId, uid);
  if (data === 'stocks') return handleStocks(chatId, uid);
  if (data === 'crypto') return handleCrypto(chatId, uid);
  if (data === 'gold') return handleGold(chatId, uid);
  if (data === 'cash') return handleCash(chatId, uid);
  if (data === 'pnl') return handlePnL(chatId, uid);
  if (data === 'history') return handleHistory(chatId, uid);
  if (data === 'porto') return handlePorto(chatId, uid);
}

// ═══════════════════════════════════════════════════════════════
// /porto — WhatsApp-style financial recap
// ═══════════════════════════════════════════════════════════════

async function handlePorto(chatId, uid) {
  const { assets, prices, exchangeRate } = await getFullPortfolio(uid);

  // Send the WhatsApp-style recap as plain text (no HTML parse_mode)
  const recapText = fmt.portoRecap(assets, exchangeRate, prices);
  await sendAuthMessage(chatId, uid, recapText, { parseMode: false });

  // Also save a snapshot to history (same as Reports page)
  // This way, even without opening the web, the data gets recorded!
  try {
    await saveHistorySnapshot(uid, assets, prices, exchangeRate);
    secureLogger.log(`[TelegramBot] History snapshot saved for user ${uid}`);
  } catch (e) {
    secureLogger.warn(`[TelegramBot] Failed to save history snapshot:`, e.message);
  }
}

// ═══════════════════════════════════════════════════════════════
// /autopilot — Toggle daily auto-send setiap malam
// ═══════════════════════════════════════════════════════════════

async function handleAutopilot(chatId, uid, args) {
  const db = getAdminDb();
  if (!db) return sendAuthMessage(chatId, uid, fmt.errorMessage('Database not available'));

  const action = args[0]?.toLowerCase();

  if (action === 'on') {
    await db.collection('telegram_autopilot').doc(uid).set({
      uid,
      chatId, // Record which chat to send to
      enabled: true,
      enabledAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    return sendAuthMessage(chatId, uid, `✅ <b>Autopilot AKTIF</b>\n\nRekap portfolio akan dikirim otomatis <b>setiap malam</b>.\n\nGunakan <code>/autopilot off</code> untuk mematikan.`);
  }

  if (action === 'off') {
    await db.collection('telegram_autopilot').doc(uid).set({
      uid,
      chatId,
      enabled: false,
      updatedAt: new Date().toISOString()
    }, { merge: true });
    return sendAuthMessage(chatId, uid, `⏹ <b>Autopilot NONAKTIF</b>\n\nRekap harian sudah dimatikan.\nGunakan <code>/autopilot on</code> untuk mengaktifkan kembali.`);
  }

  // Show current status
  try {
    const doc = await db.collection('telegram_autopilot').doc(uid).get();
    const isEnabled = doc.exists && doc.data()?.enabled === true;

    return sendAuthMessage(chatId, uid, `
⚙️ <b>Autopilot Settings</b>

Status: ${isEnabled ? '✅ AKTIF' : '⏹ NONAKTIF'}
Jadwal: Setiap Malam

<b>Cara pakai:</b>
<code>/autopilot on</code> — Aktifkan kirim harian
<code>/autopilot off</code> — Matikan kirim harian

<i>💡 Setiap user dijeda 5 detik untuk menghindari rate limit.</i>
<i>📊 Data juga otomatis ter-record ke Reports walaupun tidak buka web!</i>
    `.trim());
  } catch {
    return sendAuthMessage(chatId, uid, fmt.errorMessage('Gagal memuat status autopilot'));
  }
}

// ═══════════════════════════════════════════════════════════════
// HISTORY SNAPSHOT — Record portfolio data for Reports page
// Same as captureSnapshot in pages/reports.js
// ═══════════════════════════════════════════════════════════════

async function saveHistorySnapshot(uid, assets, prices, exchangeRate) {
  const db = getAdminDb();
  if (!db) return;

  const safeRate = Number(exchangeRate);
  if (!Number.isFinite(safeRate) || safeRate <= 0) {
    secureLogger.warn('[TelegramBot] Skipping history snapshot: live exchange rate unavailable');
    return;
  }
  const stocks = assets?.stocks || [];
  const crypto = assets?.crypto || [];
  const gold = assets?.gold || [];
  const cash = assets?.cash || [];

  // Calculate totals (same logic as reports page)
  let totalValueIDR = 0, totalValueUSD = 0, totalInvestedIDR = 0;

  const enrichedStocks = stocks.map(s => {
    const shareCount = s.market === 'US' ? parseFloat(s.lots) : parseFloat(s.lots) * 100;
    const currentPrice = s.currentPrice || 0;
    const avgPrice = parseFloat(s.avgPrice) || 0;
    let portoIDR, portoUSD, totalCostIDR;

    if (s.market === 'US') {
      const valUSD = currentPrice * shareCount;
      portoUSD = valUSD; portoIDR = valUSD * safeRate;
      totalCostIDR = avgPrice * shareCount * safeRate;
    } else {
      const valIDR = currentPrice * shareCount;
      portoIDR = valIDR; portoUSD = valIDR / safeRate;
      totalCostIDR = avgPrice * shareCount;
    }
    totalValueIDR += portoIDR; totalValueUSD += portoUSD;
    totalInvestedIDR += totalCostIDR;

    return { ...s, currentPrice, portoIDR: Math.round(portoIDR), portoUSD: Math.round(portoUSD * 100) / 100, totalCostIDR: Math.round(totalCostIDR) };
  });

  const enrichedCrypto = crypto.map(c => {
    const price = c.currentPrice || 0;
    const amount = parseFloat(c.amount) || 0;
    const avgPrice = parseFloat(c.avgPrice) || 0;
    const valUSD = price * amount;
    const portoIDR = valUSD * safeRate;
    const costIDR = avgPrice * amount * safeRate;
    totalValueIDR += portoIDR; totalValueUSD += valUSD;
    totalInvestedIDR += costIDR;

    return { ...c, currentPrice: price, portoIDR: Math.round(portoIDR), portoUSD: Math.round(valUSD * 100) / 100, totalCostIDR: Math.round(costIDR) };
  });

  const enrichedGold = gold.map(g => {
    const price = g.currentPrice || 0;
    const amount = parseFloat(g.amount) || 0;
    const avgPrice = parseFloat(g.avgPrice) || 0;
    const valIDR = price * amount;
    const costIDR = avgPrice * amount;
    totalValueIDR += valIDR; totalValueUSD += valIDR / safeRate;
    totalInvestedIDR += costIDR;

    return { ...g, portoIDR: Math.round(valIDR), portoUSD: Math.round((valIDR / safeRate) * 100) / 100, totalCostIDR: Math.round(costIDR) };
  });

  const enrichedCash = cash.map(c => {
    const amount = parseFloat(c.amount) || 0;
    totalValueIDR += amount; totalValueUSD += amount / safeRate;
    return { ...c, portoIDR: Math.round(amount), portoUSD: Math.round((amount / safeRate) * 100) / 100 };
  });

  // Clean undefined values
  const clean = (obj) => {
    if (obj === null || obj === undefined) return null;
    if (Array.isArray(obj)) return obj.map(clean).filter(i => i !== null && i !== undefined);
    if (typeof obj === 'object') {
      const c = {};
      for (const [k, v] of Object.entries(obj)) {
        if (v !== undefined) c[k] = clean(v);
      }
      return c;
    }
    return obj;
  };

  // Use Jakarta timezone for date, but shift +2 hours to avoid Vercel cron midnight jitter
  const jitterSafeDate = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const jakartaDate = jitterSafeDate.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });

  const snapshotData = clean({
    date: jakartaDate,
    totalValueIDR: Math.round(totalValueIDR),
    totalValueUSD: totalValueUSD,
    totalInvestedIDR: Math.round(totalInvestedIDR),
    exchangeRate: safeRate,
    prices: prices || {},
    timestamp: new Date().toISOString(),
    source: 'telegram',
    portfolio: {
      stocks: enrichedStocks,
      crypto: enrichedCrypto,
      gold: enrichedGold,
      cash: enrichedCash
    }
  });

  // ── Sanity Check: Reject corrupted snapshots ──────────────────
  // If API prices failed to fetch, some assets get currentPrice=0,
  // causing a massive fake drop. We compare against the last snapshot
  // and REFUSE to overwrite if the new value dropped >50%.
  try {
    const lastSnapshotQuery = await db.collection('users').doc(uid)
      .collection('history').orderBy('timestamp', 'desc').limit(1).get();
    
    if (!lastSnapshotQuery.empty) {
      const lastData = lastSnapshotQuery.docs[0].data();
      const lastValue = lastData.totalValueIDR || 0;
      
      // Only check if the previous snapshot had meaningful data
      if (lastValue > 0 && totalValueIDR > 0) {
        const dropPercent = ((lastValue - totalValueIDR) / lastValue) * 100;
        
        if (dropPercent > 50) {
          secureLogger.warn(`[Snapshot] REJECTED for ${uid}: Value dropped ${dropPercent.toFixed(1)}% (${lastValue} → ${totalValueIDR}). Likely API failure.`);
          return; // Do NOT save this corrupted snapshot
        }
      }
    }
  } catch (checkErr) {
    secureLogger.warn('[Snapshot] Sanity check failed, proceeding with save:', checkErr.message);
  }

  await db.collection('users').doc(uid).collection('history').doc(jakartaDate).set(snapshotData);
}

// ═══════════════════════════════════════════════════════════════
// DAILY AUTO-SEND — Called by cron API endpoint
// Sends /porto to all users with autopilot enabled
// Staggered: 1 minute between each user to avoid rate limits
// ═══════════════════════════════════════════════════════════════

export async function sendDailyReports(options = {}) {
  if (!getAdminDb()) {
    secureLogger.error('[TelegramBot] sendDailyReports: adminDb not available');
    return { success: false, error: 'Database not available' };
  }

  const forceSend = options.forceSend === true;

  try {
    // 1. Get ALL registered users for Autosnapshot
    const usersSnapshot = await adminDb.collection('users').get();
    if (usersSnapshot.empty) {
      return { success: true, sent: 0, snapped: 0 };
    }
    const allUsers = usersSnapshot.docs.map(doc => ({ uid: doc.id, ...doc.data() }));

    // 2. Get users who enabled Autopilot Telegram Messages (canonical doc.id === uid always beats legacy chatId-keyed docs)
    const autopilotSnapshot = await adminDb.collection('telegram_autopilot').get();
    const autopilotMap = new Map();
    autopilotSnapshot.docs.forEach(doc => {
      const data = doc.data() || {};
      const docUid = data.uid || doc.id;
      const isCanonical = doc.id === docUid;
      const existing = autopilotMap.get(docUid);
      if (!existing || isCanonical || (!existing._isCanonical && String(data.updatedAt || '') > String(existing.updatedAt || ''))) {
        autopilotMap.set(docUid, { ...data, uid: docUid, _isCanonical: isCanonical });
      }
    });

    const CHUNK_SIZE = 5; 
    let sent = 0;
    let failed = 0;
    let snapped = 0;

    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const runDayUTC = new Date().toLocaleDateString('en-CA', { timeZone: 'UTC' });
    const currentUTCHour = new Date().getUTCHours();
    
    // We send Telegram Messages during the "Night" run (roughly 15:00 - 19:00 UTC / 22:00 - 02:00 WIB)
    // OR whenever forceSend is explicitly requested (e.g. manual trigger/testing)
    const isNightRun = currentUTCHour >= 15 && currentUTCHour <= 19;
    const shouldSend = isNightRun || forceSend;

    for (let i = 0; i < allUsers.length; i += CHUNK_SIZE) {
      const chunk = allUsers.slice(i, i + CHUNK_SIZE);
      
      await Promise.all(chunk.map(async (user) => {
        const uid = user.uid;
        let autopilotData = autopilotMap.get(uid);

        // Collect all active Telegram targets: primary private/group chatId + any linked groups/channels (Dual-Mode)
        const targetChatsMap = new Map();
        const addTargetChat = (id) => {
          if (id === null || id === undefined || id === '') return;
          const key = String(id).trim();
          if (key) targetChatsMap.set(key, id);
        };
        addTargetChat(autopilotData?.chatId);
        addTargetChat(user.telegramChatId);
        addTargetChat(user.telegramGroupChatId);
        if (Array.isArray(user.telegramLinkedGroups)) {
          user.telegramLinkedGroups.forEach(addTargetChat);
        }

        const targetChats = Array.from(targetChatsMap.values());
        const targetChatId = autopilotData?.chatId || user.telegramChatId || targetChats[0] || null;
        const isAutopilotActive = autopilotData ? autopilotData.enabled === true : Boolean(targetChatId);

        if (!autopilotData && targetChatId) {
          try {
            await adminDb.collection('telegram_autopilot').doc(uid).set({
              uid,
              chatId: targetChatId,
              enabled: true,
              enabledAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            });
            autopilotData = { uid, chatId: targetChatId, enabled: true };
          } catch (autoErr) {
            secureLogger.warn(`[Cron] Auto-create autopilot record failed for ${uid}:`, autoErr.message);
          }
        }

        try {
          // ALWAYS Autosnapshot everyone, twice a day.
          const { assets, prices, exchangeRate } = await getFullPortfolio(uid, { timeout: CRON_SAFE_TIMEOUT });
          await saveHistorySnapshot(uid, assets, prices, exchangeRate);
          snapped++;

          // Send Telegram Message if shouldSend, autopilot active, and at least one target chat available
          if (shouldSend && isAutopilotActive && targetChats.length > 0) {
            const alreadySent = !forceSend && (
              (autopilotData?.lastSentDayUTC === runDayUTC) || 
              (autopilotData?.lastSentAt && autopilotData.lastSentAt.startsWith(today) && !autopilotData?.lastSentDayUTC)
            );

            if (alreadySent) {
              secureLogger.log(`[Cron] Skipping msg for ${uid}, already sent today`);
            } else {
              const recapText = fmt.portoRecap(assets, exchangeRate, prices);
              let deliveredCount = 0;

              for (const destChatId of targetChats) {
                try {
                  secureLogger.log(`[Cron] Sending ${forceSend ? 'Forced' : 'Nightly'} report to chatId ${destChatId} for UID ${uid}`);
                  // Send as plain text (parseMode: false) so special characters or group headers never emit raw HTML tags
                  const sendRes = await sendAuthMessage(destChatId, uid, `📅 Rekap Harian (Autopilot)\n\n${recapText}`, { parseMode: false });
                  if (sendRes?.ok) {
                    deliveredCount++;
                  } else {
                    secureLogger.warn(`[Cron] Delivery failed for UID ${uid} to chatId ${destChatId}:`, sendRes?.description || 'Telegram API error');
                  }
                } catch (chatErr) {
                  secureLogger.warn(`[Cron] Delivery exception for UID ${uid} to chatId ${destChatId}:`, chatErr?.message || chatErr);
                }
              }

              if (deliveredCount > 0) {
                await adminDb.collection('telegram_autopilot').doc(uid).set({
                  lastSentAt: new Date().toLocaleString('en-CA', { timeZone: 'Asia/Jakarta' }).replace(', ', 'T'),
                  lastSentDayUTC: runDayUTC,
                  chatId: targetChatId,
                  enabled: true
                }, { merge: true });
                sent++;
              } else {
                failed++;
              }
            }
          }
        } catch (error) {
          secureLogger.error(`[Cron] Failed processing for UID ${uid}:`, error.message);
          failed++;
        }
      }));
    }

    secureLogger.log(`[Cron] Complete: ${snapped} snapped, ${sent} msgs sent, ${failed} failed (Run: ${shouldSend ? 'Message' : 'Silent'})`);
    return { success: true, snapped, sent, failed, totalUsers: allUsers.length, mode: shouldSend ? 'message' : 'silent' };
  } catch (error) {
    secureLogger.error('[Cron] sendDailyReports error:', error);
    return { success: false, error: error.message };
  }
}
