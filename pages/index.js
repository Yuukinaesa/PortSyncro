// pages/index.js
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Head from 'next/head';
import dynamic from 'next/dynamic';
import Portfolio from '../components/Portfolio';
import { useAuth } from '../lib/authContext';
import { useLanguage } from '../lib/languageContext';
import { useRouter } from 'next/router';
import { collection, addDoc, query, orderBy, getDocs, doc, serverTimestamp, updateDoc, where, onSnapshot, setDoc, deleteDoc, writeBatch, getDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { FiLogOut, FiCreditCard, FiSettings, FiCheck, FiEye, FiEyeOff, FiChevronDown, FiChevronUp, FiSearch, FiX } from 'react-icons/fi';
import { calculatePortfolioValue, validateTransaction, isPriceDataAvailable, getRealPriceData, calculatePositionFromTransactions, formatIDR, formatUSD, validateIDXLots, safeGetStorage, safeSetStorage, sanitizeRestoredTransaction } from '../lib/utils';
import ErrorBoundary from '../components/ErrorBoundary';
import { fetchExchangeRate } from '../lib/fetchExchangeRate';
import Modal from '../components/Modal';
import refreshOptimizer from '../lib/refreshOptimizer';
import { usePortfolioState } from '../lib/usePortfolioState';
import Notification from '../components/Notification';

// Enterprise Performance: Dynamic Imports / Code Splitting for non-initial heavy components
const StockInput = dynamic(() => import('../components/StockInput'), { ssr: false });
const CryptoInput = dynamic(() => import('../components/CryptoInput'), { ssr: false });
const GoldInput = dynamic(() => import('../components/GoldInput'), { ssr: false });
const CashInput = dynamic(() => import('../components/CashInput'), { ssr: false });
const SettingsModal = dynamic(() => import('../components/SettingsModal'), { ssr: false });
const TransactionHistory = dynamic(() => import('../components/TransactionHistory'), { ssr: false });
const AssetAllocationModal = dynamic(() => import('../components/AssetAllocationModal'), { ssr: false });
import { secureLogger } from './../lib/security';

// Helper function to clean undefined values from objects
const cleanUndefinedValues = (obj) => {
  if (obj === null || obj === undefined) return null;
  if (typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map(item => cleanUndefinedValues(item)).filter(item => item !== null);
  }

  const cleaned = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = cleanUndefinedValues(value);
    }
  }
  return cleaned;
};

// Simplified function to build assets from transactions
function buildAssetsFromTransactions(transactions, prices, currentAssets = { stocks: [], crypto: [], gold: [], cash: [] }, exchangeRate = null) {
  secureLogger.log('buildAssetsFromTransactions called with:', {
    transactionsLength: transactions?.length || 0,
    pricesKeys: Object.keys(prices || {}),
    currentAssetsStocks: currentAssets?.stocks?.length || 0,
    currentAssetsCrypto: currentAssets?.crypto?.length || 0,
    currentAssetsCash: currentAssets?.cash?.length || 0
  });

  // Early return if no transactions
  if (!transactions || transactions.length === 0) {
    secureLogger.log('No transactions, returning current assets');
    return currentAssets;
  }

  // Use Map for better performance with large datasets
  const stocksMap = new Map();
  const cryptoMap = new Map();
  const goldMap = new Map(); // New Map for Gold
  const cashMap = new Map();

  // Process transactions in batches for better performance
  const batchSize = 100;
  for (let i = 0; i < transactions.length; i += batchSize) {
    const batch = transactions.slice(i, i + batchSize);

    batch.forEach(tx => {
      if (tx.assetType === 'stock' && tx.ticker) {
        const key = tx.ticker.toUpperCase();
        if (!stocksMap.has(key)) stocksMap.set(key, []);
        stocksMap.get(key).push(tx);
      } else if (tx.assetType === 'crypto' && tx.symbol) {
        const key = tx.symbol.toUpperCase();
        if (!cryptoMap.has(key)) cryptoMap.set(key, []);
        cryptoMap.get(key).push(tx);
      } else if (tx.assetType === 'gold' && tx.ticker) {
        const key = tx.ticker.toUpperCase();
        if (!goldMap.has(key)) goldMap.set(key, []);
        goldMap.get(key).push(tx);
      } else if (tx.assetType === 'cash' && tx.ticker) {
        const key = tx.ticker.toUpperCase();
        if (!cashMap.has(key)) cashMap.set(key, []);
        cashMap.get(key).push(tx);
      }
    });
  }

  const stocks = Array.from(stocksMap.entries()).map(([ticker, txs]) => {
    const priceObj = prices[`${ticker}.JK`] || prices[ticker];
    const currentPrice = priceObj ? priceObj.price : 0;

    // Skip delete transactions when building assets
    const validTransactions = txs.filter(tx => tx.type !== 'delete');
    if (validTransactions.length === 0) {
      secureLogger.log(`Skipping ${ticker} - no valid transactions (only delete transactions)`);
      return null;
    }

    const pos = calculatePositionFromTransactions(validTransactions, currentPrice);

    // Get market from transactions (assuming all txs for a ticker have same market)
    const market = validTransactions[0]?.market || 'IDX';

    // Check if the asset is fully sold (amount <= 0)
    if (pos.amount <= 0) {
      secureLogger.log(`Skipping ${ticker} - fully sold (amount: ${pos.amount})`);
      return null;
    }

    // Check if there's a manually set average price in current assets
    const existingAsset = currentAssets?.stocks?.find(s => s.ticker.toUpperCase() === ticker.toUpperCase());
    const useManualAvgPrice = existingAsset && existingAsset.avgPrice && existingAsset.avgPrice !== pos.avgPrice;

    return {
      ticker: ticker,
      lots: market === 'US' ? pos.amount : pos.amount / 100, // Display lots for IDX, raw shares for US (if considered 'lots' in UI, keep as is or adjust)
      // Display lots for IDX, raw shares for US
      avgPrice: useManualAvgPrice ? existingAsset.avgPrice : pos.avgPrice,
      totalCost: pos.totalCost,
      currentPrice: currentPrice,
      gain: pos.gain,
      porto: pos.porto,
      gainPercentage: pos.gainPercentage || 0,
      currency: market === 'US' ? 'USD' : 'IDR',
      market: market,
      type: 'stock',
      lastUpdate: new Date().toISOString()
    };
  }).filter(Boolean);

  const crypto = Array.from(cryptoMap.entries()).map(([symbol, txs]) => {
    const priceObj = prices[symbol];
    const currentPrice = priceObj ? priceObj.price : 0;

    // Skip delete transactions when building assets
    const validTransactions = txs.filter(tx => tx.type !== 'delete');
    if (validTransactions.length === 0) {
      secureLogger.log(`Skipping ${symbol} - no valid transactions (only delete transactions)`);
      return null;
    }

    const pos = calculatePositionFromTransactions(validTransactions, currentPrice);

    // Check if the asset is fully sold (amount <= 0)
    if (pos.amount <= 0) {
      secureLogger.log(`Skipping ${symbol} - fully sold (amount: ${pos.amount})`);
      return null;
    }

    // Check if there's a manually set average price in current assets
    const existingAsset = currentAssets?.crypto?.find(c => c.symbol.toUpperCase() === symbol.toUpperCase());
    const useManualAvgPrice = existingAsset && existingAsset.avgPrice && existingAsset.avgPrice !== pos.avgPrice;

    return {
      symbol: symbol,
      amount: pos.amount,
      avgPrice: useManualAvgPrice ? existingAsset.avgPrice : pos.avgPrice,
      totalCost: pos.totalCost,
      currentPrice: currentPrice,
      gain: pos.gain,
      porto: pos.porto,
      gainPercentage: pos.gainPercentage || 0,
      currency: 'USD', // Crypto default to USD
      type: 'crypto',
      lastUpdate: new Date().toISOString()
    };
  }).filter(Boolean);

  const gold = Array.from(goldMap.entries()).map(([ticker, txs]) => {
    // Determine price using fetched 'gold' structure in 'prices'
    // The prices object structure for gold is slightly complex: prices.gold = { digital: {...}, physical: {...} }
    // But here 'prices' is likely the specific gold asset price if flattened?
    // No, updatePrices(data.prices) spreads results.
    // In api/prices.js, 'gold' is a separate key in the result: prices = { ...stock, ...crypto, gold: ... }

    // We need to access prices.gold structure.
    // However, the 'prices' argument here is flattened by key usually for stocks/crypto... 
    // Wait, updatePrices in usePortfolioState spreads the input. 
    // If api returned { prices: { ...stocks, gold: { ... } } }, then 'prices' state has 'gold' property.

    // So we access prices.gold
    const goldPrices = prices.gold || {};
    let currentPrice = 0;

    const sampleTx = txs.find(t => t.type !== 'delete') || txs[0];
    const subtype = sampleTx.subtype || 'digital';
    let brand = sampleTx.brand || 'pegadaian';

    // Extract brand from ticker if not properly set (e.g., GOLD-ANTAM -> antam)
    if (ticker && ticker.includes('-')) {
      const extractedBrand = ticker.split('-')[1]?.toLowerCase();
      if (['antam', 'ubs', 'galeri24'].includes(extractedBrand)) {
        brand = extractedBrand;
        secureLogger.log(`Extracted brand '${brand}' from ticker '${ticker}'`);
      }
    }

    // Auto-detect subtype from ticker
    const effectiveSubtype = ticker?.toUpperCase() === 'GOLD-DIGITAL' ? 'digital' :
      (ticker?.includes('-') && ['ANTAM', 'UBS', 'GALERI24'].includes(ticker.split('-')[1]?.toUpperCase()) ? 'physical' : subtype);

    if (effectiveSubtype === 'digital') {
      currentPrice = goldPrices.digital?.sellPrice || goldPrices.digital?.price || 0;
    } else {
      const b = brand.toLowerCase();
      if (goldPrices.physical && goldPrices.physical[b]) {
        currentPrice = goldPrices.physical[b].price || 0;
        secureLogger.log(`Gold ${ticker}: Using physical price for '${b}': ${currentPrice}`);
      } else if (goldPrices.digital?.sellPrice) {
        currentPrice = goldPrices.digital.sellPrice;
        secureLogger.warn(`Gold ${ticker}: Physical brand '${b}' not found, using digital sellPrice: ${currentPrice}`);
      }
    }

    // Fallback: if no API prices yet, use currentPrice from latest transaction
    if (currentPrice === 0 && txs.length > 0) {
      const latestTx = txs[txs.length - 1];
      currentPrice = latestTx.currentPrice || latestTx.price || 0;
      secureLogger.log(`Gold ${ticker}: Fallback to tx.currentPrice: ${currentPrice}`);
    }

    // Skip delete transactions when building assets
    const validTransactions = txs.filter(tx => tx.type !== 'delete');
    if (validTransactions.length === 0) return null;

    const pos = calculatePositionFromTransactions(validTransactions, currentPrice);

    if (pos.amount <= 0) return null;

    return {
      ticker: ticker,
      name: sampleTx.name || ticker,
      weight: pos.amount, // Weight in grams
      amount: pos.amount, // Required for AssetTable
      lots: pos.amount, // reuse lots field for generic amount if needed by table
      avgPrice: pos.avgPrice,
      totalCost: pos.totalCost,
      currentPrice: currentPrice,
      gain: pos.gain,
      porto: pos.porto,
      gainPercentage: pos.gainPercentage || 0,
      currency: 'IDR',
      market: 'Gold',
      type: 'gold',
      subtype: subtype,
      brand: brand,
      lastUpdate: new Date().toISOString()
    };
  }).filter(Boolean);

  const cash = Array.from(cashMap.entries()).map(([ticker, txs]) => {
    // For cash, price is always 1 (as it is the base currency value itself)
    // We treat 'ticker' as the Bank/Wallet name
    const currentPrice = 1;

    // Skip delete transactions when building assets
    const validTransactions = txs.filter(tx => tx.type !== 'delete');
    if (validTransactions.length === 0) {
      return null;
    }

    const pos = calculatePositionFromTransactions(validTransactions, currentPrice);

    if (pos.amount <= 0) {
      return null;
    }

    return {
      ticker: ticker, // Bank Name
      amount: pos.amount, // Total Balance
      avgPrice: 1, // Always 1 for cash
      totalCost: pos.amount, // Cost is same as amount for cash
      currentPrice: 1,
      gain: 0, // No gain/loss on cash holdings usually (unless currency diff, but here simplified)
      porto: pos.amount,
      portoIDR: pos.amount, // Assume IDR for now
      portoUSD: exchangeRate && exchangeRate > 0 ? Math.round((pos.amount / exchangeRate) * 100) / 100 : 0,
      gainPercentage: 0,
      currency: 'IDR',
      type: 'cash',
      lastUpdate: new Date().toISOString()
    };
  }).filter(Boolean);

  return {
    stocks: stocks,
    crypto: crypto,
    gold: gold,
    cash: cash
  };
}

export default function Home() {
  const [activeTab, setActiveTab] = useState('portfolio');
  const [loading, setLoading] = useState(true);
  const { user, loading: authLoading, logout, logoutAllSessions, getUserPortfolio, saveUserPortfolio } = useAuth();
  const { t, language } = useLanguage();
  const router = useRouter();
  const [confirmModal, setConfirmModal] = useState(null);
  const [sellingLoading, setSellingLoading] = useState(false);
  const [pricesLoading, setPricesLoading] = useState(false);
  const [rateLimitNotification, setRateLimitNotification] = useState(null);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isAllocationModalOpen, setIsAllocationModalOpen] = useState(false);
  const [resetProgress, setResetProgress] = useState(0);
  const [resetStatus, setResetStatus] = useState('');
  const [restoreComplete, setRestoreComplete] = useState(false);
  const restoreInProgressRef = useRef(false); // Flag to prevent race condition during restore
  const [pendingSnapshot, setPendingSnapshot] = useState(null); // Queue for snapshot: null | 'auto' | 'manual'
  const [pendingBackup, setPendingBackup] = useState(false); // Queue for backup
  const [pendingRestore, setPendingRestore] = useState(null); // Queue for restore (holds file)
  // [FIX BUG-04] Debounce ref to throttle Firestore writes from saveUserPortfolio
  const savePortfolioTimerRef = useRef(null);
  const lastSavedAssetsSignatureRef = useRef(''); // Tracks structural assets to avoid writes on pure price updates
  const lastSnapshotDateRef = useRef(''); // Tracks today's snapshot to avoid redundant reads/writes
  const lastSnapshotTimeRef = useRef(0);



  // CRITICAL FIX: Stable ref for assets to prevent performPriceFetch from recreating
  const assetsRef = useRef(null);



  // Hide Balance State (Lifted from Portfolio)
  const [hideBalance, setHideBalance] = useState(() => safeGetStorage('hideBalance', 'false') === 'true');

  // Unified Collapsible Header & Navigation Bar State with LocalStorage Persistence
  const [isHeaderCollapsed, setIsHeaderCollapsed] = useState(false);

  // Restore saved header collapse preference on mount (SSR safe)
  useEffect(() => {
    const saved = safeGetStorage('isHeaderCollapsed', null);
    if (saved !== null) {
      setIsHeaderCollapsed(saved === 'true');
    }
  }, []);

  // Save preference handler
  const setHeaderCollapsedWithPersistence = useCallback((val) => {
    setIsHeaderCollapsed(val);
    safeSetStorage('isHeaderCollapsed', String(val));
  }, []);

  // User Profile Dropdown Menu State (Mobile & Desktop)
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const userMenuRef = useRef(null);

  // Close user dropdown on click outside or escape key
  useEffect(() => {
    if (!isUserMenuOpen) return;
    const handleClickOutside = (e) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target)) {
        setIsUserMenuOpen(false);
      }
    };
    const handleEscape = (e) => {
      if (e.key === 'Escape') setIsUserMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside);
    window.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isUserMenuOpen]);

  const [searchQuery, setSearchQuery] = useState('');

  // Global shortcut to focus top navbar search (Press '/' or 'Ctrl+K' / 'Cmd+K')
  useEffect(() => {
    const handleKeyDown = (e) => {
      const activeEl = document.activeElement;
      const tag = activeEl?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || activeEl?.isContentEditable) {
        if (e.key === 'Escape' && activeEl?.id === 'top-navbar-search') {
          activeEl.blur();
        }
        return;
      }

      if ((e.key === '/' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) && !e.shiftKey) {
        e.preventDefault();
        const searchInput = document.getElementById('top-navbar-search');
        if (searchInput) {
          searchInput.focus();
          searchInput.select();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    safeSetStorage('hideBalance', hideBalance);
  }, [hideBalance]);

  // Prevent accidental close during operations
  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (resetProgress > 0 && resetProgress < 100) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [resetProgress]);

  // Use Portfolio State Manager
  const {
    assets,
    transactions,
    prices,
    exchangeRate,
    lastUpdate,
    isInitialized,
    isLoading: portfolioLoading,
    initialize: initializePortfolio,
    setOwnerUid: setPortfolioOwnerUid,
    updateTransactions,
    updatePrices,
    updateExchangeRate,
    addTransaction,
    deleteAsset,
    getAsset,
    getPortfolioSummary,
    rebuildPortfolio,
    reset
  } = usePortfolioState();

  // Total unique assets count across all categories for unified badge
  const totalAssetCount = useMemo(() => {
    return (assets?.stocks?.length || 0) + (assets?.crypto?.length || 0) + (assets?.gold?.length || 0) + (assets?.cash?.length || 0);
  }, [assets]);

  // Generic Pending Action Handler for UI interactions during price updates
  const pendingFeatureActionRef = useRef(null);

  const executeWithPriceCheck = useCallback((actionFn, actionName = 'Tindakan', ...args) => {
    if (pricesLoading || portfolioLoading) {
      secureLogger.log(`${actionName} blocked: Prices are currently updating. Queueing action...`);
      pendingFeatureActionRef.current = () => actionFn(...args);

      setConfirmModal({
        isOpen: true,
        title: t('pleaseWait') || 'Mohon Tunggu',
        message: language === 'en'
          ? `Prices are updating. ${actionName} will start automatically when finished.`
          : `Harga sedang diperbarui. ${actionName} akan otomatis berjalan setelah selesai.`,
        type: 'info',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
      return;
    }
    return actionFn(...args);
  }, [pricesLoading, portfolioLoading, t, language]);

  const wrapFeatureWithPriceCheck = useCallback((actionFn, actionName = 'Tindakan') => {
    return (...args) => executeWithPriceCheck(actionFn, actionName, ...args);
  }, [executeWithPriceCheck]);

  useEffect(() => {
    if (!pricesLoading && !portfolioLoading && pendingFeatureActionRef.current) {
      secureLogger.log('Price update complete, executing queued Feature action');
      const actionQueue = pendingFeatureActionRef.current;
      pendingFeatureActionRef.current = null;
      setConfirmModal(null);
      const timerId = setTimeout(() => actionQueue(), 300);
      return () => clearTimeout(timerId);
    }
  }, [pricesLoading, portfolioLoading]);

  // Keep assetsRef, userRef, exchangeRateRef, pricesRef in sync
  useEffect(() => {
    assetsRef.current = assets;
  }, [assets]);

  const userRef = useRef(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  const exchangeRateRef = useRef(exchangeRate);
  useEffect(() => {
    exchangeRateRef.current = exchangeRate;
  }, [exchangeRate]);

  const pricesRef = useRef(prices);
  useEffect(() => {
    pricesRef.current = prices;
  }, [prices]);

  const isFetchingPricesRef = useRef(false);
  const fetchExchangeRateDataRef = useRef(null);

  // Add refs for intervals
  const refreshIntervalRef = useRef(null);
  const exchangeIntervalRef = useRef(null);
  const initialRefreshDoneRef = useRef(false);
  const initialPriceFetchDoneRef = useRef(false);
  const isInitializingRef = useRef(false);

  // Memoize formatPrice function
  const formatPrice = useCallback((value, currency = 'IDR') => {
    try {
      if (value === undefined || value === null || isNaN(value) || value === 0) {
        return currency === 'IDR' ? formatIDR(0) : formatUSD(0);
      }

      if (currency === 'IDR') {
        return formatIDR(value, 0);
      } else {
        return formatUSD(value, 2);
      }
    } catch (error) {
      secureLogger.error('Error formatting price:', error);
      return value.toString();
    }
  }, []);

  // Redirect to login if not authenticated
  useEffect(() => {
    let cancelled = false;
    const checkAuth = async () => {
      if (!authLoading) {
        if (!user) {
          const portfolioOwnerChanged = setPortfolioOwnerUid(null);
          // Clean up portfolio state and initial fetch guards on logout
          initialRefreshDoneRef.current = false;
          initialPriceFetchDoneRef.current = false;
          lastSavedAssetsSignatureRef.current = '';
          if (!portfolioOwnerChanged) reset();
          router.replace('/login');
        } else {
          setPortfolioOwnerUid(user.uid);
          try {
            setLoading(true);
            const portfolio = await getUserPortfolio();
            if (cancelled) return;
            secureLogger.log('Loaded portfolio from Firestore:', portfolio);

            // Initialize portfolio state manager
            initializePortfolio(portfolio);
          } catch (error) {
            if (!cancelled) {
              secureLogger.error("Error loading portfolio:", error);
            }
          } finally {
            if (!cancelled) {
              setLoading(false);
            }
          }
        }
      }
    };

    checkAuth();
    return () => {
      cancelled = true;
    };
  }, [user, authLoading, router, getUserPortfolio, initializePortfolio, setPortfolioOwnerUid, reset]);

  // Separate function for actual price fetching
  const performPriceFetchRef = useRef(null);
  const performPriceFetch = useCallback(async (retryAttempt = 0) => {
    const currentUser = userRef.current;
    // Prevent fetching if user is not authenticated
    if (!currentUser) {
      secureLogger.log('Skip price fetch - User not authenticated');
      return;
    }

    if (isFetchingPricesRef.current) {
      secureLogger.log('Price fetch already in progress, skipping duplicate call');
      return;
    }
    isFetchingPricesRef.current = true;
    setPricesLoading(true);

    try {
      // Use assetsRef.current to access latest assets without dependency
      const currentAssets = assetsRef.current;

      if (!currentAssets) {
        secureLogger.log('No assets to fetch prices for');
        return;
      }

      // Filter valid stocks and prepare tickers
      const validStocks = (currentAssets?.stocks || []).filter(stock => {
        if (!stock || !stock.ticker || !stock.ticker.trim()) return false;
        if (stock.lots <= 0) return false;
        return true;
      });

      const stockTickers = validStocks.map(stock => {
        // Respect the market property if available
        if (stock.market === 'US') {
          return stock.ticker;
        }
        // Fallback/Default to IDX
        const cleanTicker = stock.ticker.trim().toUpperCase();
        return cleanTicker.endsWith('.JK') ? cleanTicker : `${cleanTicker}.JK`;
      });

      const cryptoSymbols = (currentAssets?.crypto || [])
        .filter(crypto => crypto && crypto.symbol && crypto.symbol.trim() && crypto.symbol.toUpperCase() !== 'INVALID')
        .map(crypto => crypto.symbol);

      const hasGold = currentAssets?.gold && currentAssets.gold.length > 0;

      if (stockTickers.length === 0 && cryptoSymbols.length === 0 && !hasGold) {
        secureLogger.log('No valid tickers/assets to fetch (no stocks, crypto, or gold)');
        return;
      }

      const requestData = {
        stocks: stockTickers.filter(ticker => ticker && ticker.trim()),
        crypto: cryptoSymbols.filter(symbol => symbol && symbol.trim()),
        gold: true // Always fetch gold prices
      };

      secureLogger.log(`Fetching prices (Attempt ${retryAttempt}):`, requestData);

      const currentRate = exchangeRateRef.current;
      const sendPricesRequest = async (idToken) => fetch(`/api/prices?_t=${Date.now()}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache',
          'Expires': '0',
          ...(idToken && { 'Authorization': `Bearer ${idToken}` })
        },
        body: JSON.stringify({
          ...requestData,
          exchangeRate: typeof currentRate === 'number' ? currentRate : null,
          userId: currentUser?.uid || null,
          timestamp: Date.now()
        }),
      });

      const token = currentUser ? await currentUser.getIdToken() : null;
      let response = await sendPricesRequest(token);

      if (response.status === 401 && retryAttempt === 0 && currentUser) {
        secureLogger.warn('Received 401 from /api/prices, forcing ID token refresh...');
        const refreshedToken = await currentUser.getIdToken(true);
        if (refreshedToken) {
          response = await sendPricesRequest(refreshedToken);
        }
      }

      if (!response.ok) {
        if (response.status === 429) {
          secureLogger.warn('Rate limit hit, will retry later');
          refreshOptimizer.markRateLimitHit();
          return;
        }
        secureLogger.warn(`API error: ${response.status}`);
        const hasExistingPrices = pricesRef.current && Object.keys(pricesRef.current).length > 0;
        if (!hasExistingPrices && retryAttempt >= 3) {
          setRateLimitNotification({
            isOpen: true,
            title: 'Gagal Memuat Harga',
            message: `Terjadi kesalahan saat memuat harga dari server (HTTP ${response.status}). Periksa koneksi internet Anda atau coba lagi beberapa saat lagi.`,
            type: 'warning'
          });
        }
        return;
      }

      const data = await response.json();
      secureLogger.log('Received prices:', data.prices);

      refreshOptimizer.resetRateLimit();
      updatePrices(data.prices);

    } catch (error) {
      secureLogger.error('Error fetching prices:', error);
      const hasExistingPrices = pricesRef.current && Object.keys(pricesRef.current).length > 0;
      if (!hasExistingPrices && retryAttempt >= 3) {
        setRateLimitNotification({
          isOpen: true,
          title: 'Masalah Koneksi / API',
          message: `Gagal memperbarui harga real-time: ${error.message || error}. Pastikan koneksi internet Anda aktif.`,
          type: 'warning'
        });
      }
    } finally {
      isFetchingPricesRef.current = false;
      setPricesLoading(false);
    }
  }, [updatePrices]);

  useEffect(() => {
    performPriceFetchRef.current = performPriceFetch;
  }, [performPriceFetch]);


  // Simplified price fetching function with debouncing and refresh optimizer
  const fetchPrices = useCallback(async (immediate = false) => {
    if (pricesLoading && !immediate) {
      secureLogger.log('Skipping fetch - already loading prices');
      return;
    }

    if (!immediate) {
      await refreshOptimizer.triggerRefresh(async () => {
        await performPriceFetch();
      });
    } else {
      if (refreshOptimizer.canRefresh()) {
        await performPriceFetch();
      } else {
        secureLogger.log('Rate limited, queuing immediate refresh');
        refreshOptimizer.queueRefresh(async () => {
          await performPriceFetch();
        });
      }
    }
  }, [pricesLoading, performPriceFetch]);

  // Update exchange rate function - PURE REAL TIME ONLY, ZERO DUMMY DATA
  const fetchExchangeRateData = useCallback(async () => {
    try {
      const rateData = await fetchExchangeRate();
      if (rateData && typeof rateData.rate === 'number' && rateData.rate > 0) {
        updateExchangeRate(rateData.rate);
      }
    } catch (error) {
      secureLogger.error('Error fetching exchange rate:', error);
      // STRICT: JANGAN GUNAKAN DUMMY DATA. Biarkan rate real yang ada tetap aktif.
    }
  }, [updateExchangeRate]);

  useEffect(() => {
    fetchExchangeRateDataRef.current = fetchExchangeRateData;
  }, [fetchExchangeRateData]);

  // Manual refresh exchange rate function (for button clicks)
  const handleRefreshExchangeRate = useCallback(async () => {
    try {
      const rateData = await fetchExchangeRate();
      if (rateData && typeof rateData.rate === 'number' && rateData.rate > 0) {
        updateExchangeRate(rateData.rate);
      }
    } catch (error) {
      secureLogger.error('Error fetching exchange rate:', error);
      // STRICT: JANGAN GUNAKAN DUMMY DATA. Biarkan rate real yang ada tetap aktif.
    }
  }, [updateExchangeRate]);

  // Manual trigger for immediate refresh (prices only, not exchange rate)
  const triggerImmediateRefresh = useCallback(async () => {
    secureLogger.log('Manual refresh triggered (prices only)');
    try {
      await performPriceFetch();
      rebuildPortfolio();
      secureLogger.log('Manual refresh completed');
    } catch (error) {
      secureLogger.error('Error in manual refresh:', error);
    }
  }, [performPriceFetch, rebuildPortfolio]);

  // Update prices function
  const triggerPriceUpdate = useCallback(async () => {
    if (assets?.stocks?.length > 0 || assets?.crypto?.length > 0) {
      await performPriceFetch();
    }
  }, [assets?.stocks?.length, assets?.crypto?.length, performPriceFetch]);

  // Auto-refresh prices after restore when assets are populated
  useEffect(() => {
    if (restoreComplete) {
      const hasAssets = (assets?.stocks?.length > 0 || assets?.crypto?.length > 0);
      if (hasAssets) {
        secureLogger.log('Assets updated after restore, fetching prices...');
        performPriceFetch(true);
        setRestoreComplete(false);
      }
    }
  }, [assets, restoreComplete, performPriceFetch]);

  // Set up intervals for exchange rate and price updates - STABLE & LEAK-FREE
  useEffect(() => {
    if (!user || !isInitialized) return;

    // Run initial exchange rate fetch ONCE when initialized
    if (!initialRefreshDoneRef.current) {
      initialRefreshDoneRef.current = true;
      fetchExchangeRateDataRef.current?.();
    }

    // Exchange rate update every 5 minutes
    exchangeIntervalRef.current = setInterval(() => {
      fetchExchangeRateDataRef.current?.();
    }, 300000);

    // Price refresh every 2 minutes
    refreshIntervalRef.current = setInterval(() => {
      const currentAssets = assetsRef.current;
      const hasStocksOrCrypto = (currentAssets?.stocks?.length > 0 || currentAssets?.crypto?.length > 0);
      const hasGold = currentAssets?.gold?.length > 0;
      if (hasStocksOrCrypto || hasGold) {
        performPriceFetchRef.current?.();
      }
    }, 120000);

    // Clean up intervals on unmount
    return () => {
      if (exchangeIntervalRef.current) {
        clearInterval(exchangeIntervalRef.current);
        exchangeIntervalRef.current = null;
      }
      if (refreshIntervalRef.current) {
        clearInterval(refreshIntervalRef.current);
        refreshIntervalRef.current = null;
      }
    };
  }, [user, isInitialized]);

  // Fetch initial asset prices as soon as portfolio holdings populate (handles onSnapshot arriving after getUserPortfolio)
  useEffect(() => {
    if (!user || !isInitialized || initialPriceFetchDoneRef.current) return;
    const hasHoldings = (assets?.stocks?.length > 0 || assets?.crypto?.length > 0 || assets?.gold?.length > 0);
    if (hasHoldings) {
      initialPriceFetchDoneRef.current = true;
      performPriceFetchRef.current?.();
    }
  }, [user, isInitialized, assets]);


  // Manual refresh functions

  // Helper to extract structural asset holding signature (excluding live market price fluctuations)
  const getAssetStructuralSignature = useCallback((assetList) => {
    if (!assetList) return '';
    const extract = (items = [], type) => (items || []).map(item => ({
      t: item.ticker || item.symbol || '',
      a: item.lots !== undefined ? item.lots : (item.amount || 0),
      b: item.broker || item.exchange || '',
      p: item.avgPrice || item.entryPrice || 0,
      m: item.market || '',
      u: item.useManualPrice || false,
      mp: item.manualPrice || 0,
      tp: type
    }));
    return JSON.stringify({
      s: extract(assetList.stocks, 's'),
      c: extract(assetList.crypto, 'c'),
      g: extract(assetList.gold, 'g'),
      k: extract(assetList.cash, 'k')
    });
  }, []);

  // Save portfolio to Firestore ONLY when asset holdings structure changes (buy/sell/edit/delete)
  // [OPTIMIZATION] Prevents writing to Firestore every 2 minutes when background price updates occur
  useEffect(() => {
    if (user && !loading && !authLoading && saveUserPortfolio && assets && isInitialized) {
      const currentSignature = getAssetStructuralSignature(assets);

      // If structural holdings have not changed (only market prices changed), SKIP Firestore write!
      if (lastSavedAssetsSignatureRef.current === currentSignature) {
        return;
      }

      // Clear any existing timer
      if (savePortfolioTimerRef.current) {
        clearTimeout(savePortfolioTimerRef.current);
      }
      // Debounce: only write to Firestore 5 seconds after assets stop changing
      savePortfolioTimerRef.current = setTimeout(() => {
        lastSavedAssetsSignatureRef.current = currentSignature;
        saveUserPortfolio(assets);
        savePortfolioTimerRef.current = null;
      }, 5000);
    }
    // Cleanup on unmount
    return () => {
      if (savePortfolioTimerRef.current) {
        clearTimeout(savePortfolioTimerRef.current);
      }
    };
  }, [assets, user, loading, authLoading, saveUserPortfolio, isInitialized, getAssetStructuralSignature]);

  // Fetch transactions and update portfolio state
  useEffect(() => {
    if (!user) {
      secureLogger.log('No user found, skipping transaction fetch');
      return;
    }

    secureLogger.log('Fetching transactions for user:', user.uid);
    const q = query(
      collection(db, 'users', user.uid, 'transactions'),
      orderBy('timestamp', 'desc')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      // Skip processing if restore is in progress to prevent race condition
      if (restoreInProgressRef.current) {
        secureLogger.log('Restore in progress, skipping snapshot processing');
        return;
      }

      // Safeguard log for empty snapshot
      if (snapshot.docs.length === 0) {
        secureLogger.log('Warning: Snapshot received 0 documents. User ID:', user.uid);
      }

      secureLogger.log('Received transaction snapshot:', snapshot.size, 'documents');
      const newTransactions = snapshot.docs.map(doc => {
        const data = doc.data();
        const timestamp = data.timestamp;
        const timestampISO = timestamp ? (timestamp.toDate ? timestamp.toDate().toISOString() : timestamp) : new Date().toISOString();

        return {
          id: doc.id,
          ...data,
          timestamp: timestampISO
        };
      });

      // Update portfolio state manager
      updateTransactions(newTransactions, user.uid);
    }, (error) => {
      secureLogger.error('Error in transaction listener:', error);
    });

    return () => {
      secureLogger.log('Cleaning up transaction listener');
      unsubscribe();
    };
  }, [user, updateTransactions]);

  // Daily Snapshot Logic
  // Reusable Snapshot Function
  const recordDailySnapshot = useCallback(async (force = false) => {
    // User Requirement: Wait for price update before snapshot to ensure accuracy
    // This applies to BOTH manual and auto snapshots now
    if (pricesLoading) {
      if (force) {
        secureLogger.log('Manual snapshot deferred: Waiting for price update');
        setPendingSnapshot('manual'); // Manual always takes precedence/overwrites
        setConfirmModal({
          isOpen: true,
          title: t('pleaseWait') || 'Mohon Tunggu',
          message: language === 'en'
            ? 'Updating prices for accuracy... Snapshot will be taken automatically.'
            : 'Sedang memperbarui harga... Snapshot akan diambil otomatis setelah selesai.',
          type: 'info',
          confirmText: t('ok') || 'OK',
          onConfirm: () => setConfirmModal(null)
        });
      } else {
        // For auto-snapshot, queue it only if we don't already have a manual one pending
        // This prevents an auto-trigger from "downgrading" a pending manual request
        if (pendingSnapshot !== 'manual') {
          secureLogger.log('Auto snapshot deferred: Waiting for price update');
          setPendingSnapshot('auto');
        } else {
          secureLogger.log('Auto snapshot skipped: Pending manual snapshot already queued');
        }
      }
      return;
    }

    if (!user || loading || authLoading || !assets || !isInitialized) {
      if (force) {
        setConfirmModal({
          isOpen: true,
          title: t('pleaseWait') || 'Mohon Tunggu',
          message: language === 'en' ? 'Data is not ready yet. Please try again shortly.' : 'Data belum siap, coba sesaat lagi.',
          type: 'warning',
          confirmText: t('ok') || 'OK',
          onConfirm: () => setConfirmModal(null)
        });
      }
      return;
    }

    // Use Local Date
    const dateObj = new Date();
    const today = dateObj.toLocaleDateString('en-CA');
    const snapshotRef = doc(db, 'users', user.uid, 'history', today);

    // [OPTIMIZATION] If today's snapshot was already recorded/verified in this session and it's an auto-trigger (!force),
    // skip network read/write to save Firestore quota unless at least 1 hour has elapsed
    if (!force && lastSnapshotDateRef.current === today && (Date.now() - lastSnapshotTimeRef.current < 3600000)) {
      return;
    }

    try {
      const docSnap = await getDoc(snapshotRef);

      // CRITICAL: Calculate values using LIVE PRICES, exactly like Portfolio.js does!
      // This ensures snapshot matches what user sees in Portfolio
      const safeExchangeRate = exchangeRate && exchangeRate > 0 ? exchangeRate : 0;
      if (safeExchangeRate <= 0) {
        secureLogger.warn('Skipping daily snapshot: live exchange rate unavailable');
        if (force) {
          setConfirmModal({
            isOpen: true,
            title: t('error') || 'Gagal',
            message: language === 'en' ? 'Live USD/IDR exchange rate is unavailable. Please try again shortly.' : 'Kurs USD/IDR live belum tersedia. Coba sesaat lagi.',
            type: 'warning',
            confirmText: t('ok') || 'OK',
            onConfirm: () => setConfirmModal(null)
          });
        }
        return;
      }

      const stocks = assets.stocks || [];
      const crypto = assets.crypto || [];
      const gold = assets.gold || [];
      const cash = assets.cash || [];

      // Calculate STOCKS using LIVE prices (same logic as Portfolio.js)
      let stocksValueIDR = 0;
      let stocksValueUSD = 0;
      let stocksInvestedIDR = 0;
      stocks.forEach(stock => {
        // Get live price from prices state (same as Portfolio.js)
        const priceKey = stock.market === 'US' ? stock.ticker : `${stock.ticker}.JK`;
        const realtimePrice = prices[priceKey];
        let currentPrice = stock.entryPrice || 0;
        if (realtimePrice && realtimePrice.price) {
          currentPrice = realtimePrice.price;
        }

        const shareCount = stock.market === 'US' ? (stock.lots || 0) : (stock.lots || 0) * 100;

        if (stock.market === 'US') {
          const valueUSD = currentPrice * shareCount;
          stocksValueUSD += valueUSD;
          stocksValueIDR += valueUSD * safeExchangeRate;
        } else {
          const valueIDR = currentPrice * shareCount;
          stocksValueIDR += valueIDR;
          stocksValueUSD += valueIDR / safeExchangeRate;
        }

        // Calculate invested from average price (cost basis)
        const avgPrice = stock.avgPrice || stock.entryPrice || 0;
        if (stock.market === 'US') {
          stocksInvestedIDR += avgPrice * shareCount * safeExchangeRate;
        } else {
          stocksInvestedIDR += avgPrice * shareCount;
        }
      });

      // Calculate CRYPTO using LIVE prices (same logic as Portfolio.js)
      let cryptoValueIDR = 0;
      let cryptoValueUSD = 0;
      let cryptoInvestedIDR = 0;
      crypto.forEach(c => {
        // Get live price from prices state
        let price;
        if ((c.useManualPrice || c.isManual) && (c.manualPrice || c.price || c.avgPrice)) {
          price = c.manualPrice || c.price || c.avgPrice;
        } else {
          price = prices[c.symbol]?.price || c.currentPrice || 0;
        }

        const amount = parseFloat(c.amount) || 0;
        const valUSD = price * amount;
        cryptoValueUSD += valUSD;
        cryptoValueIDR += valUSD * safeExchangeRate;

        // Calculate invested from average price
        const avgPrice = c.avgPrice || c.entryPrice || 0;
        cryptoInvestedIDR += avgPrice * amount * safeExchangeRate;
      });

      // Calculate GOLD (using live gold prices when available)
      const goldPrices = prices.gold || {};
      let goldValueIDR = 0;
      let goldValueUSD = 0;
      let goldInvestedIDR = 0;
      gold.forEach(g => {
        let price = g.currentPrice || 0;
        const subtype = g.subtype || 'digital';
        const brand = (g.brand || '').toLowerCase();
        if (!g.useManualPrice) {
          if (subtype === 'digital' && (goldPrices.digital?.sellPrice || goldPrices.digital?.price)) {
            price = goldPrices.digital.sellPrice || goldPrices.digital.price;
          } else if (brand && goldPrices.physical?.[brand]?.price) {
            price = goldPrices.physical[brand].price;
          } else if (goldPrices.digital?.sellPrice) {
            price = goldPrices.digital.sellPrice;
          }
        }
        const amount = parseFloat(g.weight) || 0;
        const valIDR = price * amount;

        goldValueIDR += valIDR;
        goldValueUSD += valIDR / safeExchangeRate;

        // Calculate invested
        const avgPrice = g.avgPrice || g.entryPrice || 0;
        goldInvestedIDR += avgPrice * amount;
      });

      // Calculate CASH (no P/L, just value)
      let cashValueIDR = 0;
      let cashValueUSD = 0;
      cash.forEach(c => {
        const amount = parseFloat(c.amount) || 0;
        if (c.currency === 'USD') {
          cashValueUSD += amount;
          cashValueIDR += amount * safeExchangeRate;
        } else {
          cashValueIDR += amount;
          cashValueUSD += amount / safeExchangeRate;
        }
      });

      // Total Value includes ALL assets (including cash)
      const totalValueIDR = stocksValueIDR + cryptoValueIDR + goldValueIDR + cashValueIDR;
      const totalValueUSD = stocksValueUSD + cryptoValueUSD + goldValueUSD + cashValueUSD;

      // Total Invested EXCLUDES cash - cash is not an investment, has no P/L
      const totalInvestedIDR = stocksInvestedIDR + cryptoInvestedIDR + goldInvestedIDR;

      // Active Invested EXCLUDES both cash and standby stablecoins (USDT & USDC)
      let stablecoinCostIDR = 0;
      let stablecoinValueUSD = 0;
      (crypto || []).forEach(c => {
        const sym = (c.symbol || '').toUpperCase().trim();
        if (sym === 'USDT' || sym === 'USDC') {
          const avgPrice = c.avgPrice || c.entryPrice || 1.0;
          const amount = parseFloat(c.amount) || 0;
          stablecoinCostIDR += avgPrice * amount * safeExchangeRate;
          const price = prices[c.symbol]?.price || c.currentPrice || 1.0;
          stablecoinValueUSD += price * amount;
        }
      });
      const activeInvestedIDR = Math.max(0, totalInvestedIDR - stablecoinCostIDR);


      // DEBUG: Log what we're calculating
      secureLogger.log('[SNAPSHOT DEBUG] Using LIVE PRICES - Asset counts:', {
        stocks: stocks.length,
        crypto: crypto.length,
        gold: gold.length,
        cash: cash.length
      });
      secureLogger.log('[SNAPSHOT DEBUG] Value breakdown (IDR) with LIVE prices:', {
        stocksValueIDR: Math.round(stocksValueIDR),
        cryptoValueIDR: Math.round(cryptoValueIDR),
        goldValueIDR: Math.round(goldValueIDR),
        cashValueIDR: Math.round(cashValueIDR),
        totalValueIDR: Math.round(totalValueIDR)
      });
      secureLogger.log('[SNAPSHOT DEBUG] Invested breakdown (IDR):', {
        stocksInvestedIDR: Math.round(stocksInvestedIDR),
        cryptoInvestedIDR: Math.round(cryptoInvestedIDR),
        goldInvestedIDR: Math.round(goldInvestedIDR),
        totalInvestedIDR: Math.round(totalInvestedIDR)
      });

      // Create ENRICHED portfolio with correct values calculated from LIVE PRICES
      // This ensures when reports.js reads the snapshot, values match what Portfolio displayed
      const enrichedPortfolio = {
        stocks: stocks.map(stock => {
          const priceKey = stock.market === 'US' ? stock.ticker : `${stock.ticker}.JK`;
          const realtimePrice = prices[priceKey];
          let currentPrice = stock.entryPrice || 0;
          if (realtimePrice && realtimePrice.price) {
            currentPrice = realtimePrice.price;
          }
          const shareCount = stock.market === 'US' ? (stock.lots || 0) : (stock.lots || 0) * 100;
          const avgPrice = stock.avgPrice || stock.entryPrice || 0;

          let portoIDR, portoUSD, totalCostIDR;
          if (stock.market === 'US') {
            const valueUSD = currentPrice * shareCount;
            portoUSD = valueUSD;
            portoIDR = valueUSD * safeExchangeRate;
            totalCostIDR = avgPrice * shareCount * safeExchangeRate;
          } else {
            const valueIDR = currentPrice * shareCount;
            portoIDR = valueIDR;
            portoUSD = valueIDR / safeExchangeRate;
            totalCostIDR = avgPrice * shareCount;
          }

          return {
            ...stock,
            currentPrice,
            porto: portoIDR,
            portoIDR: Math.round(portoIDR),
            portoUSD: Math.round(portoUSD * 100) / 100,
            totalCost: totalCostIDR,
            totalCostIDR: Math.round(totalCostIDR)
          };
        }),
        crypto: crypto.map(c => {
          let price;
          if ((c.useManualPrice || c.isManual) && (c.manualPrice || c.price || c.avgPrice)) {
            price = c.manualPrice || c.price || c.avgPrice;
          } else {
            price = prices[c.symbol]?.price || c.currentPrice || 0;
          }
          const amount = parseFloat(c.amount) || 0;
          const avgPrice = c.avgPrice || c.entryPrice || 0;

          const valUSD = price * amount;
          const portoIDR = valUSD * safeExchangeRate;
          const totalCostIDR = avgPrice * amount * safeExchangeRate;

          return {
            ...c,
            currentPrice: price,
            porto: valUSD,
            portoUSD: Math.round(valUSD * 100) / 100,
            portoIDR: Math.round(portoIDR),
            totalCost: avgPrice * amount,
            totalCostIDR: Math.round(totalCostIDR)
          };
        }),
        gold: gold.map(g => {
          let price = g.currentPrice || 0;
          const subtype = g.subtype || 'digital';
          const brand = (g.brand || '').toLowerCase();
          if (!g.useManualPrice) {
            if (subtype === 'digital' && (goldPrices.digital?.sellPrice || goldPrices.digital?.price)) {
              price = goldPrices.digital.sellPrice || goldPrices.digital.price;
            } else if (brand && goldPrices.physical?.[brand]?.price) {
              price = goldPrices.physical[brand].price;
            } else if (goldPrices.digital?.sellPrice) {
              price = goldPrices.digital.sellPrice;
            }
          }
          const amount = parseFloat(g.weight) || 0;
          const avgPrice = g.avgPrice || g.entryPrice || 0;

          const valIDR = price * amount;
          const totalCostIDR = avgPrice * amount;

          return {
            ...g,
            currentPrice: price,
            porto: valIDR,
            portoIDR: Math.round(valIDR),
            portoUSD: Math.round((valIDR / safeExchangeRate) * 100) / 100,
            totalCost: totalCostIDR,
            totalCostIDR: Math.round(totalCostIDR)
          };
        }),
        cash: cash.map(c => {
          const amount = parseFloat(c.amount) || 0;
          let portoIDR, portoUSD;
          if (c.currency === 'USD') {
            portoUSD = amount;
            portoIDR = amount * safeExchangeRate;
          } else {
            portoIDR = amount;
            portoUSD = amount / safeExchangeRate;
          }
          return {
            ...c,
            porto: portoIDR,
            portoIDR: Math.round(portoIDR),
            portoUSD: Math.round(portoUSD * 100) / 100
          };
        })
      };

      // Total Portofolio Waktu Utuh sebelum kena profit/loss (Modal Invested + Saldo Kas Bank)
      const initialPortoIDR = totalInvestedIDR + cashValueIDR;
      const initialPortoUSD = (safeExchangeRate > 0 ? (totalInvestedIDR / safeExchangeRate) : 0) + cashValueUSD;

      const snapshotData = {
        date: today,
        totalValueIDR: Math.round(totalValueIDR),
        totalValueUSD: totalValueUSD,
        totalInvestedIDR: Math.round(totalInvestedIDR),
        activeInvestedIDR: Math.round(activeInvestedIDR),
        initialPortoIDR: Math.round(initialPortoIDR),
        initialPortoUSD: Math.round(initialPortoUSD * 100) / 100,
        stablecoinValueUSD: Math.round(stablecoinValueUSD * 100) / 100,
        exchangeRate: safeExchangeRate,
        timestamp: serverTimestamp(),
        portfolio: cleanUndefinedValues(enrichedPortfolio)
      };

      if (force || !docSnap.exists()) {
        secureLogger.log(`Recording daily snapshot (${force ? 'Manual' : 'Auto'}):`, today);
        // Use full overwrite (no merge) to prevent portfolio array duplication
        await setDoc(snapshotRef, snapshotData);
        lastSnapshotDateRef.current = today;
        lastSnapshotTimeRef.current = Date.now();
        if (force) {
          setConfirmModal({
            isOpen: true,
            title: t('success') || 'Berhasil',
            message: language === 'en' ? 'Snapshot saved successfully!' : 'Snapshot berhasil disimpan!',
            type: 'success',
            confirmText: t('ok') || 'OK',
            onConfirm: () => setConfirmModal(null)
          });
        }
      } else {
        // Auto-update throttle: Only update if last update was > 1 hour (3600 seconds) ago
        const lastData = docSnap.data();
        // Handle Firestore Timestamp or standard Date string/object
        let lastTime = new Date(0);
        if (lastData.timestamp?.toDate) {
          lastTime = lastData.timestamp.toDate();
        } else if (lastData.timestamp) {
          lastTime = new Date(lastData.timestamp);
        }

        const now = new Date();
        const diffMs = now - lastTime;
        const diffSeconds = diffMs / 1000;

        // [OPTIMIZATION] Throttle background snapshot rewrites to at least 1 hour (3600s) instead of 10s
        if (diffSeconds >= 3600) {
          secureLogger.log(`Auto-updating daily snapshot (throttle: ${diffSeconds.toFixed(1)}s passed)`);
          // Use full overwrite (no merge) to prevent portfolio array duplication
          await setDoc(snapshotRef, snapshotData);
          lastSnapshotDateRef.current = today;
          lastSnapshotTimeRef.current = Date.now();
        } else {
          lastSnapshotDateRef.current = today;
          lastSnapshotTimeRef.current = Date.now();
        }
      }
    } catch (err) {
      secureLogger.error('Error saving daily snapshot:', err);
      if (force) {
        setConfirmModal({
          isOpen: true,
          title: t('error') || 'Gagal',
          message: (language === 'en' ? 'Failed to save snapshot: ' : 'Gagal menyimpan snapshot: ') + err.message,
          type: 'error',
          confirmText: t('ok') || 'OK',
          onConfirm: () => setConfirmModal(null)
        });
      }
    }
  }, [user, assets, prices, loading, authLoading, isInitialized, exchangeRate, t, language, pricesLoading, pendingSnapshot]);

  // Effect to execute pending snapshot once prices are loaded
  useEffect(() => {
    if (!pricesLoading && pendingSnapshot) {
      secureLogger.log(`Price update complete, executing pending ${pendingSnapshot} snapshot`);
      const isManual = pendingSnapshot === 'manual';
      setPendingSnapshot(null); // Clear flag

      // Wait a brief moment to ensure state is settled
      const timerId = setTimeout(() => {
        recordDailySnapshot(isManual);
      }, 500);
      return () => clearTimeout(timerId);
    }
  }, [pricesLoading, pendingSnapshot, recordDailySnapshot]);

  // Daily Snapshot Logic (Auto - Debounce on Change)
  // Executes once shortly after assets/user init, or 5s after real asset modifications
  useEffect(() => {
    // Debounce check for changes
    const timeoutId = setTimeout(() => {
      if (!loading && !authLoading && assets && isInitialized) {
        recordDailySnapshot(false);
      }
    }, 5000);

    return () => clearTimeout(timeoutId);
  }, [recordDailySnapshot, loading, authLoading, assets, isInitialized]);



  // This function is no longer needed as Firebase listener handles updates automatically

  const addStock = async (stock) => {
    try {
      secureLogger.log('Adding stock:', stock);

      if (!user) {
        throw new Error('User not authenticated');
      }

      // Validate required fields
      if (!stock.ticker || !stock.lots) {
        throw new Error('Missing required fields: ticker or lots');
      }

      // Validate numeric values ONLY for IDX
      // For US, lots is shares/100 (can be fractional), so skip this validation or use different one
      if (stock.market !== 'US') {
        validateIDXLots(stock.lots);
      }

      // Format timestamp
      const now = new Date();
      const formattedDate = now.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });

      // Calculate values based on currency
      let valueIDR, valueUSD;
      const shareCount = stock.market === 'US' ? stock.lots : stock.lots * 100;

      // Use Manual Average Price if available (User Input), otherwise use Current Market Price
      // This ensures the Cost Basis is recorded correctly as per user input
      const transactionPrice = stock.avgPrice || stock.price;

      if (stock.currency === 'IDR') {
        valueIDR = transactionPrice * shareCount;
        valueUSD = exchangeRate && exchangeRate > 0 ? valueIDR / exchangeRate : 0;
      } else { // USD
        valueUSD = transactionPrice * shareCount;
        valueIDR = exchangeRate && exchangeRate > 0 ? valueUSD * exchangeRate : 0;
      }

      // Create transaction data
      const transactionData = {
        type: 'buy',
        assetType: 'stock',
        ticker: stock.ticker,
        amount: stock.market === 'US' ? stock.lots : stock.lots * 100, // Store amount in shares
        price: transactionPrice, // Use the determined transaction price for cost basis
        valueIDR: valueIDR,
        valueUSD: valueUSD,
        date: formattedDate,
        timestamp: serverTimestamp(),
        currency: stock.currency,
        market: stock.market || 'IDX', // Store market info
        status: 'completed',
        userId: user.uid,
        broker: stock.broker || null, // Create asset with broker info
        ...(stock.entry && { entry: stock.entry })
      };

      // Save to Firestore
      const transactionRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), transactionData);
      secureLogger.log('Transaction saved with ID:', transactionRef.id);

      // Immediately update portfolio with current price (keep using current market price for display)
      const currentPrices = { ...prices };
      // Use proper key based on market
      const priceKey = stock.market === 'US' ? stock.ticker : `${stock.ticker}.JK`;

      currentPrices[priceKey] = {
        price: stock.price, // Keep tracking CURRENT price for value, but cost basis is in transaction
        currency: stock.currency || (stock.market === 'US' ? 'USD' : 'IDR'),
        change: stock.change || stock.changePercent || 0, // Use fetched change if available
        changeTime: '24h',
        lastUpdate: new Date().toISOString()
      };
      updatePrices(currentPrices);

      // Rebuild portfolio immediately to reflect the new price
      setTimeout(() => {
        rebuildPortfolio();
      }, 100);

      // Smart refresh - only fetch prices for the newly added asset
      setTimeout(async () => {
        try {
          const token = user ? await user.getIdToken() : null;
          const response = await fetch('/api/prices', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token && { 'Authorization': `Bearer ${token}` })
            },
            body: JSON.stringify({
              stocks: [priceKey],
              crypto: [],
              exchangeRate: exchangeRate,
              userId: user?.uid || null
            }),
          });

          if (response.ok) {
            const data = await response.json();
            const newPrices = { ...pricesRef.current, ...data.prices };
            updatePrices(newPrices);
            rebuildPortfolio();
          }
        } catch (error) {
          secureLogger.error('Error fetching updated price for new stock:', error);
        }
      }, 2000); // Wait 2 seconds before fetching updated price

      // Show success notification
      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: t('stockSuccessfullyAdded', { ticker: stock.ticker }),
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error in addStock:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: t('failedToAddStock', { error: error.message }),
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const addCrypto = async (crypto) => {
    try {
      secureLogger.log('Adding crypto:', crypto);

      if (!user) {
        throw new Error('User not authenticated');
      }

      let cryptoPrice = null;

      // Ensure we don't re-fetch for manual assets or if price is already reliable
      if (crypto.isManual) {
        cryptoPrice = { price: crypto.price, change: 0 };
        secureLogger.log('Using manual price for crypto:', cryptoPrice);
      } else {
        // Fetch current crypto price
        try {
          const token = user ? await user.getIdToken() : null;
          const response = await fetch('/api/prices', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token && { 'Authorization': `Bearer ${token}` })
            },
            body: JSON.stringify({
              stocks: [],
              crypto: [crypto.symbol],
              exchangeRate: exchangeRate,
              userId: user?.uid || null
            }),
          });

          if (!response.ok) {
            if (response.status === 429) {
              secureLogger.warn('Rate limit hit while adding crypto, will retry later');
              // Mark rate limit hit in refresh optimizer
              refreshOptimizer.markRateLimitHit();

              // Show rate limit notification with retry option
              setConfirmModal({
                isOpen: true,
                title: t('rateLimitExceeded'),
                message: t('rateLimitMessage') + ' Click OK to retry in 30 seconds.',
                type: 'warning',
                confirmText: 'OK',
                onConfirm: () => {
                  setConfirmModal(null);
                  // Retry after 30 seconds
                  setTimeout(async () => {
                    try {
                      await addCrypto(crypto);
                    } catch (retryError) {
                      secureLogger.error('Retry failed:', retryError);
                    }
                  }, 30000);
                }
              });
              return;
            }

            // Handle other API errors - Log but don't crash if we have a fallback
            secureLogger.warn(`Failed to fetch crypto price (HTTP ${response.status})`);
          } else {
            const data = await response.json();
            if (data.prices && data.prices[crypto.symbol]) {
              cryptoPrice = data.prices[crypto.symbol];
            }
          }
        } catch (fetchErr) {
          secureLogger.warn('Error fetching crypto price in addCrypto:', fetchErr);
        }
      }

      // Fallback if API failed but we have a manual/user price
      if ((!cryptoPrice || !cryptoPrice.price) && crypto.price > 0) {
        secureLogger.log('Falling back to provided crypto price (Manual):', crypto.price);
        cryptoPrice = { price: crypto.price, change: 0 };
        // Force manual flag if it wasn't set, as we are now using manual price
        crypto.isManual = true;
      }

      if (!cryptoPrice || !cryptoPrice.price) {
        throw new Error('Invalid crypto price data received. Please provide a manual price.');
      }

      secureLogger.log('Fetched crypto price:', cryptoPrice);

      // Format timestamp
      const now = new Date();
      const formattedDate = now.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });

      // Calculate total value based on average price (Cost Basis) or current API price
      // Use Manual Average Price if available (User Input), otherwise use Current Market Price
      const transactionPrice = crypto.avgPrice || crypto.price || cryptoPrice.price;

      const totalValueUSD = transactionPrice * crypto.amount;
      const totalValueIDR = exchangeRate && exchangeRate > 0 ? totalValueUSD * exchangeRate : 0;

      // Create transaction data
      const transactionData = {
        type: 'buy',
        assetType: 'crypto',
        symbol: crypto.symbol,
        amount: crypto.amount,
        price: transactionPrice, // Use cost basis price
        valueIDR: totalValueIDR,
        valueUSD: totalValueUSD,
        date: formattedDate,
        timestamp: serverTimestamp(),
        currency: 'USD',
        status: 'completed',
        userId: user.uid,
        exchange: crypto.exchange || null, // Create asset with exchange info
        ...(crypto.entry && { entry: crypto.entry })
      };

      // Save to Firestore
      const transactionRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), transactionData);
      secureLogger.log('Crypto transaction saved with ID:', transactionRef.id);

      // The Firebase listener will automatically update the portfolio state
      // No need to manually add to portfolio state manager

      // Immediately update portfolio with current price
      const currentPrices = { ...prices };
      currentPrices[crypto.symbol] = {
        price: crypto.price,
        currency: 'USD',
        change: crypto.change || crypto.changePercent || 0, // Use fetched change if available
        changeTime: '24h',
        lastUpdate: new Date().toISOString()
      };
      updatePrices(currentPrices);
      rebuildPortfolio();

      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: t('cryptoSuccessfullyAdded', { symbol: crypto.symbol }),
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error in addCrypto:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: t('failedToAddCrypto', { error: error.message }),
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const addGold = async (gold) => {
    try {
      secureLogger.log('Adding gold:', gold);
      if (!user) throw new Error('User not authenticated');

      // avgPrice = purchase price per gram (what user paid)
      // price = current market price per gram (for valuation)
      const purchasePrice = gold.avgPrice || gold.price; // Use avgPrice for cost basis
      const currentMarketPrice = gold.price; // Current price for reference

      const transactionData = {
        type: 'buy',
        assetType: 'gold',
        ticker: gold.ticker,
        name: gold.name,
        amount: gold.weight, // Grams
        price: purchasePrice, // IMPORTANT: Use purchase price for cost calculation!
        avgPrice: purchasePrice, // Store purchase price explicitly
        currentPrice: currentMarketPrice, // Store current market price separately
        valueIDR: purchasePrice * gold.weight, // Cost = purchase price × weight
        valueUSD: (exchangeRate && exchangeRate > 0) ? (purchasePrice * gold.weight) / exchangeRate : 0,
        date: new Date().toLocaleString('id-ID'),
        timestamp: serverTimestamp(),
        currency: 'IDR',
        market: 'Gold',
        subtype: gold.subtype,
        brand: gold.brand,
        broker: gold.broker,
        status: 'completed',
        userId: user.uid,
        useManualPrice: gold.useManualPrice || false,
        manualPrice: gold.manualPrice || null,
        isManual: false // Never block live price updates
      };

      const docRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), transactionData);
      secureLogger.log('Gold transaction saved:', docRef.id);

      // Trigger immediate refresh for gold prices
      setTimeout(() => performPriceFetch(), 500);

      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: `Berhasil menambahkan ${gold.name} (${gold.weight}g)`,
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error adding gold:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: 'Gagal menambahkan emas: ' + error.message,
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const addCash = async (cashAsset) => {
    try {
      secureLogger.log('Adding cash:', cashAsset);

      if (!user) {
        throw new Error('User not authenticated');
      }

      // Format timestamp
      const now = new Date();
      const formattedDate = now.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });

      // Create transaction data for Cash
      const transactionData = {
        type: 'buy', // Treated as buy/deposit
        assetType: 'cash',
        ticker: cashAsset.ticker, // Bank Name
        amount: cashAsset.amount,
        price: 1, // 1:1 for cash
        valueIDR: cashAsset.amount,
        valueUSD: exchangeRate && exchangeRate > 0 ? cashAsset.amount / exchangeRate : 0,
        date: formattedDate,
        timestamp: serverTimestamp(),
        currency: 'IDR',
        status: 'completed',
        userId: user.uid
      };

      // Save to Firestore
      const transactionRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), transactionData);
      secureLogger.log('Cash transaction saved with ID:', transactionRef.id);

      // Success Notification
      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: 'Aset kas berhasil ditambahkan',
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

      // Rebuild
      setTimeout(() => {
        rebuildPortfolio();
      }, 100);

    } catch (error) {
      secureLogger.error('Error in addCash:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: error.message,
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  // Portfolio State Manager handles all updates automatically
  const updateStock = (ticker, updatedStock, oldAsset = null) => {
    secureLogger.log('updateStock called for:', ticker, updatedStock, oldAsset);

    // Determine market (default to IDX if not specified)
    const isUS = updatedStock.market === 'US';
    const shareCount = isUS ? parseFloat(updatedStock.lots) : parseFloat(updatedStock.lots) * 100;

    // Validate that lots is a whole number ONLY for IDX
    if (!isUS) {
      validateIDXLots(updatedStock.lots);
    }

    // Create a transaction to update the average price
    const updateTransaction = {
      type: 'update',
      assetType: 'stock',
      ticker: ticker.toUpperCase(),
      amount: shareCount, // Store amount in shares
      price: updatedStock.avgPrice, // Use the new average price (per share)
      valueIDR: isUS
        ? (exchangeRate && exchangeRate > 0 ? (shareCount * updatedStock.avgPrice * exchangeRate) : 0)
        : (shareCount * updatedStock.avgPrice),
      valueUSD: isUS
        ? (shareCount * updatedStock.avgPrice)
        : (exchangeRate && exchangeRate > 0 ? (shareCount * updatedStock.avgPrice) / exchangeRate : 0),
      date: new Date().toLocaleString('id-ID'),
      timestamp: serverTimestamp(),
      currency: isUS ? 'USD' : 'IDR',
      market: isUS ? 'US' : 'IDX',
      status: 'completed',
      userId: user.uid,
      description: 'Average price updated by user',
      broker: updatedStock.broker || null, // Save broker info
      // Save manual price settings if present - both flags must be consistent
      useManualPrice: updatedStock.useManualPrice || false,
      isManual: updatedStock.isManual || false, // Reset isManual when resetting to market
      manualPrice: updatedStock.manualPrice || null
    };

    secureLogger.log('Update transaction created:', updateTransaction);

    // Save to Firestore first
    const saveToFirestore = async () => {
      try {
        // Handle Broker Change: If broker changed, delete the old asset first
        if (oldAsset && oldAsset.broker !== updatedStock.broker) {
          secureLogger.log(`Broker changed from ${oldAsset.broker} to ${updatedStock.broker}. Deleting old asset...`);

          const deleteTransaction = {
            type: 'delete',
            assetType: 'stock',
            ticker: ticker.toUpperCase(),
            amount: 0,
            price: 0,
            total: 0,
            userId: user.uid,
            timestamp: serverTimestamp(),
            description: 'Asset moved to new broker',
            broker: oldAsset.broker // Delete specific holding by OLD broker
          };

          await addDoc(collection(db, 'users', user.uid, 'transactions'), deleteTransaction);
          secureLogger.log('Old asset deleted successfully due to broker change');
        }

        const transactionRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), updateTransaction);
        secureLogger.log('Update transaction saved to Firestore with ID:', transactionRef.id);

        // Add to portfolio state manager
        addTransaction({
          id: transactionRef.id,
          ...updateTransaction,
          timestamp: new Date().toISOString()
        });

        // Force portfolio rebuild with multiple attempts
        secureLogger.log('Force portfolio rebuild after updating stock');

        // First attempt - immediate
        rebuildPortfolio();

        // Second attempt - after a short delay
        setTimeout(() => {
          rebuildPortfolio();
        }, 300);

        // Third attempt - ensure portfolio values are updated
        setTimeout(() => {
          rebuildPortfolio();
        }, 800);

        // Force immediate refresh to update UI
        setTimeout(async () => {
          await triggerImmediateRefresh();
        }, 500);

      } catch (error) {
        secureLogger.error('Error saving update transaction to Firestore:', error);
      }
    };

    // Execute the save operation
    saveToFirestore();
  };

  const updateCrypto = (symbol, updatedCrypto, oldAsset = null) => {
    secureLogger.log('updateCrypto called for:', symbol, updatedCrypto, oldAsset);

    // Create a transaction to update the average price
    const updateTransaction = {
      type: 'update',
      assetType: 'crypto',
      symbol: symbol.toUpperCase(),
      amount: updatedCrypto.amount,
      price: updatedCrypto.avgPrice, // Use the new average price (per unit)
      valueIDR: exchangeRate && exchangeRate > 0 ? (updatedCrypto.amount * updatedCrypto.avgPrice) * exchangeRate : 0,
      valueUSD: updatedCrypto.amount * updatedCrypto.avgPrice,
      date: new Date().toLocaleString('id-ID'),
      timestamp: serverTimestamp(),
      currency: 'USD',
      status: 'completed',
      userId: user.uid,
      description: 'Average price updated by user',
      exchange: updatedCrypto.exchange || null, // Save exchange info
      // Save manual price settings if present - both flags must be consistent
      useManualPrice: updatedCrypto.useManualPrice || false,
      isManual: updatedCrypto.isManual || false, // Reset isManual when resetting to market
      manualPrice: updatedCrypto.manualPrice || null
    };
    secureLogger.log('Update transaction created:', updateTransaction);

    // Save to Firestore first
    const saveToFirestore = async () => {
      try {
        // Handle Exchange Change: If exchange changed, delete the old asset first
        if (oldAsset && oldAsset.exchange !== updatedCrypto.exchange) {
          secureLogger.log(`Exchange changed from ${oldAsset.exchange} to ${updatedCrypto.exchange}. Deleting old asset...`);

          const deleteTransaction = {
            type: 'delete',
            assetType: 'crypto',
            symbol: symbol.toUpperCase(),
            amount: 0,
            price: 0,
            total: 0,
            userId: user.uid,
            timestamp: serverTimestamp(),
            description: 'Asset moved to new exchange',
            exchange: oldAsset.exchange // Delete specific holding by OLD exchange
          };

          await addDoc(collection(db, 'users', user.uid, 'transactions'), deleteTransaction);
          secureLogger.log('Old asset deleted successfully due to exchange change');
        }

        const transactionRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), updateTransaction);
        secureLogger.log('Update transaction saved to Firestore with ID:', transactionRef.id);

        // Add to portfolio state manager
        addTransaction({
          id: transactionRef.id,
          ...updateTransaction,
          timestamp: new Date().toISOString()
        });

        // Force portfolio rebuild with multiple attempts
        secureLogger.log('Force portfolio rebuild after updating crypto');

        // First attempt - immediate
        rebuildPortfolio();

        // Second attempt - after a short delay
        setTimeout(() => {
          rebuildPortfolio();
        }, 300);

        // Third attempt - ensure portfolio values are updated
        setTimeout(() => {
          rebuildPortfolio();
        }, 800);

        // Force immediate refresh to update UI
        setTimeout(async () => {
          await triggerImmediateRefresh();
        }, 500);

      } catch (error) {
        secureLogger.error('Error saving update transaction to Firestore:', error);
      }
    };

    // Execute the save operation
    saveToFirestore();
  };

  const updateGold = (ticker, updatedGold, oldAsset = null) => {
    secureLogger.log('updateGold called for:', ticker, updatedGold, oldAsset);

    // Create a transaction to update the average price
    const updateTransaction = {
      type: 'update',
      assetType: 'gold',
      ticker: ticker.toUpperCase(),
      amount: parseFloat(updatedGold.amount), // Grams
      price: updatedGold.avgPrice, // Costs per gram
      valueIDR: parseFloat(updatedGold.amount) * updatedGold.avgPrice,
      valueUSD: (exchangeRate && exchangeRate > 0) ? (parseFloat(updatedGold.amount) * updatedGold.avgPrice) / exchangeRate : 0,
      date: new Date().toLocaleString('id-ID'),
      timestamp: serverTimestamp(),
      currency: 'IDR',
      status: 'completed',
      userId: user.uid,
      description: 'Average price updated by user',
      broker: updatedGold.broker || null, // Broker/Location
      subtype: updatedGold.subtype || null,
      brand: updatedGold.brand || null,
      // Save manual price settings if present - both flags must be consistent
      useManualPrice: updatedGold.useManualPrice || false,
      isManual: updatedGold.isManual || false, // Reset isManual when resetting to market
      manualPrice: updatedGold.manualPrice || null
    };

    secureLogger.log('Update transaction created (Gold):', updateTransaction);

    const saveToFirestore = async () => {
      try {
        // If broker/location changed, create a delete record for the old entry (if it had a broker)
        if (oldAsset && oldAsset.broker && oldAsset.broker !== updatedGold.broker) {
          secureLogger.log(`Broker changed from ${oldAsset.broker} to ${updatedGold.broker}. Deleting old asset...`);
          const deleteTransaction = {
            type: 'delete',
            assetType: 'gold',
            ticker: ticker.toUpperCase(),
            amount: 0,
            price: 0,
            total: 0,
            userId: user.uid,
            timestamp: serverTimestamp(),
            description: 'Asset moved to new location',
            broker: oldAsset.broker
          };
          await addDoc(collection(db, 'users', user.uid, 'transactions'), deleteTransaction);
        }

        const transactionRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), updateTransaction);
        secureLogger.log('Update transaction saved to Firestore with ID:', transactionRef.id);

        addTransaction({
          id: transactionRef.id,
          ...updateTransaction,
          timestamp: new Date().toISOString()
        });

        secureLogger.log('Force portfolio rebuild after updating gold');

        // Force portfolio rebuild with multiple attempts (matching updateStock pattern)
        rebuildPortfolio();
        setTimeout(() => rebuildPortfolio(), 300);
        setTimeout(() => rebuildPortfolio(), 800);

        // Force immediate refresh to update UI
        setTimeout(async () => {
          await triggerImmediateRefresh();
        }, 500);

        // Notify success
        setConfirmModal({
          isOpen: true,
          title: t('success') || 'Sukses',
          message: t('successUpdated') || 'Aset berhasil diperbarui',
          type: 'success',
          confirmText: t('ok') || 'OK',
          onConfirm: () => setConfirmModal(null)
        });

      } catch (error) {
        secureLogger.error('Error saving updated gold:', error);
        setConfirmModal({
          isOpen: true,
          title: t('error') || 'Error',
          message: `Gagal menyimpan: ${error.message}`,
          type: 'error',
          confirmText: t('ok') || 'OK',
          onConfirm: () => setConfirmModal(null)
        });
      }
    };

    // Execute the save operation
    saveToFirestore();
  };


  const deleteStock = async (ticker, asset) => {
    try {
      secureLogger.log('DELETE stock:', ticker, asset);

      // Check if stock exists (prefer specific passed holding over first-match)
      const stock = asset || getAsset('stock', ticker);
      if (!stock) {
        secureLogger.error('Stock not found:', ticker);
        return;
      }

      // Store actual asset data so delete transaction shows value in history
      const isUS = stock.market === 'US';
      const totalShares = isUS ? (stock.lots || 0) : ((stock.lots || 0) * 100);
      const deletedPrice = stock.currentPrice || stock.avgPrice || 0;
      const deletedValueIDR = stock.portoIDR || stock.porto || (deletedPrice * totalShares);
      const deletedValueUSD = stock.portoUSD || (exchangeRate && exchangeRate > 0 ? deletedValueIDR / exchangeRate : 0);

      // Add delete transaction to Firestore
      const deleteTransaction = {
        assetType: 'stock',
        ticker: ticker.toUpperCase(),
        type: 'delete',
        amount: totalShares,
        price: deletedPrice,
        total: deletedPrice * totalShares,
        avgPrice: stock.avgPrice || 0,
        valueIDR: deletedValueIDR,
        valueUSD: deletedValueUSD,
        currency: isUS ? 'USD' : 'IDR',
        market: stock.market || 'IDX',
        userId: user.uid,
        timestamp: serverTimestamp(),
        description: 'Asset deleted by user',
        broker: asset?.broker || null // Delete specific holding by broker
      };

      await addDoc(collection(db, 'users', user.uid, 'transactions'), deleteTransaction);

      // Don't manually delete from portfolio state manager - let the transaction listener handle it
      // This ensures consistency with the transaction-based approach

      // Show success notification
      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: t('stockSuccessfullyDeleted', { ticker: ticker }),
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error deleting stock:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: t('failedToDeleteStock', { error: error.message }),
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const deleteCrypto = async (symbol, asset) => {
    try {
      secureLogger.log('DELETE crypto:', symbol, asset);

      // Check if crypto exists (prefer specific passed holding)
      const crypto = asset || getAsset('crypto', symbol);
      if (!crypto) {
        secureLogger.error('Crypto not found:', symbol);
        return;
      }

      // Store actual asset data so delete transaction shows value in history
      const deletedAmount = crypto.amount || 0;
      const deletedPrice = crypto.currentPrice || crypto.avgPrice || 0;
      const deletedValueUSD = crypto.portoUSD || crypto.porto || (deletedPrice * deletedAmount);
      const deletedValueIDR = crypto.portoIDR || (exchangeRate && exchangeRate > 0 ? deletedValueUSD * exchangeRate : 0);

      // Add delete transaction to Firestore
      const deleteTransaction = {
        assetType: 'crypto',
        symbol: symbol.toUpperCase(),
        type: 'delete',
        amount: deletedAmount,
        price: deletedPrice,
        total: deletedPrice * deletedAmount,
        avgPrice: crypto.avgPrice || 0,
        valueIDR: deletedValueIDR,
        valueUSD: deletedValueUSD,
        currency: 'USD',
        userId: user.uid,
        timestamp: serverTimestamp(),
        description: 'Asset deleted by user',
        exchange: asset?.exchange || null // Delete specific holding by exchange
      };

      await addDoc(collection(db, 'users', user.uid, 'transactions'), deleteTransaction);

      // Don't manually delete from portfolio state manager - let the transaction listener handle it
      // This ensures consistency with the transaction-based approach

      // Show success notification
      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: t('cryptoSuccessfullyDeleted', { symbol: symbol }),
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error deleting crypto:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: t('failedToDeleteCrypto', { error: error.message }),
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const deleteGold = async (ticker, asset) => {
    try {
      secureLogger.log('DELETE gold:', ticker, asset);
      const gold = asset || getAsset('gold', ticker);
      if (!gold) {
        secureLogger.error('Gold not found:', ticker);
        return;
      }

      // Store actual asset data so delete transaction shows value in history
      const deletedAmount = gold.weight || gold.amount || 0;
      const deletedPrice = gold.currentPrice || gold.avgPrice || 0;
      const deletedValueIDR = gold.portoIDR || gold.porto || (deletedPrice * deletedAmount);
      const deletedValueUSD = gold.portoUSD || (exchangeRate && exchangeRate > 0 ? deletedValueIDR / exchangeRate : 0);

      const deleteTransaction = {
        assetType: 'gold',
        ticker: ticker.toUpperCase(),
        type: 'delete',
        amount: deletedAmount,
        price: deletedPrice,
        total: deletedPrice * deletedAmount,
        avgPrice: gold.avgPrice || 0,
        valueIDR: deletedValueIDR,
        valueUSD: deletedValueUSD,
        currency: 'IDR',
        userId: user.uid,
        timestamp: serverTimestamp(),
        description: 'Asset deleted by user',
        broker: asset?.broker || null
      };

      await addDoc(collection(db, 'users', user.uid, 'transactions'), deleteTransaction);

      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: `Berhasil menghapus emas ${ticker}`,
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error deleting gold:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: 'Gagal menghapus emas: ' + error.message,
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const handleSellStock = async (ticker, asset, amountToSell) => {
    try {
      setSellingLoading(true);

      // Match stock by ticker AND broker when available
      const stock = asset || assets?.stocks?.find(s => s.ticker === ticker);
      if (!stock) {
        secureLogger.error('Stock not found:', ticker);
        return;
      }

      const isUS = stock.market === 'US';
      // Get current price from prices state using market-aware ticker key
      const tickerKey = isUS ? stock.ticker : `${stock.ticker}.JK`;

      let priceData = prices[tickerKey];
      if (!priceData) {
        // Try to fetch fresh price data before selling
        secureLogger.log('Price data not available, attempting to fetch fresh data...');

        const stockTickers = [tickerKey];
        const requestData = {
          stocks: stockTickers,
          crypto: [],
          exchangeRate: exchangeRate
        };

        try {
          const token = user ? await user.getIdToken() : null;
          const response = await fetch('/api/prices', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token && { 'Authorization': `Bearer ${token}` })
            },
            body: JSON.stringify({
              ...requestData,
              userId: user?.uid || null
            }),
          });

          if (response.ok) {
            const data = await response.json();
            updatePrices(data.prices);
            priceData = data.prices[tickerKey];
          } else if (response.status === 429) {
            secureLogger.warn('Rate limit hit when fetching fresh price data for selling');
            priceData = stock.currentPrice ? { price: stock.currentPrice, currency: stock.currency || (isUS ? 'USD' : 'IDR') } : null;
          } else {
            secureLogger.warn(`API error when fetching fresh price data: ${response.status}`);
          }
        } catch (fetchError) {
          secureLogger.error('Error fetching fresh price data:', fetchError);
        }

        // If still no price data after fresh fetch, throw error
        if (!priceData) {
          throw new Error(t('priceDataUnavailable'));
        }
      }

      const shareCount = isUS ? amountToSell : amountToSell * 100;
      let valueIDR, valueUSD;

      if (priceData.currency === 'IDR') {
        valueIDR = priceData.price * shareCount;
        valueUSD = exchangeRate && exchangeRate > 0 ? valueIDR / exchangeRate : 0;
      } else {
        valueUSD = priceData.price * shareCount;
        valueIDR = exchangeRate && exchangeRate > 0 ? valueUSD * exchangeRate : 0;
      }

      // Portfolio state manager will handle asset updates automatically based on transactions

      // Add transaction (SELL) to Firestore
      const now = new Date();
      const formattedDate = now.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });

      const transactionData = {
        type: 'sell',
        ticker: stock.ticker,
        amount: shareCount, // Store amount in shares, not lots
        price: priceData.price,
        avgPrice: stock.avgPrice,
        valueIDR,
        valueUSD,
        timestamp: serverTimestamp(), // Use serverTimestamp for consistency
        assetType: 'stock',
        market: stock.market || 'IDX',
        currency: priceData.currency || (isUS ? 'USD' : 'IDR'),
        date: formattedDate,
        userId: user ? user.uid : null,
        status: 'completed',
        broker: stock.broker || null // Add broker to identify specific holding
      };

      // Save transaction to Firestore
      if (user) {
        const docRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), transactionData);
        secureLogger.log('Sell transaction saved with ID:', docRef.id, 'Data:', transactionData);
      }

      // Show success notification
      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: t('stockSuccessfullySold', { amount: amountToSell, ticker: asset.ticker }),
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

      // Force portfolio rebuild and refresh after selling
      setTimeout(async () => {
        secureLogger.log('Forcing portfolio rebuild after sell transaction');
        await fetchPrices(true); // Force immediate refresh
        rebuildPortfolio(); // Force portfolio rebuild
      }, 500);

    } catch (error) {
      secureLogger.error('Error selling stock:', error);
      setConfirmModal({
        isOpen: true,
        title: t('errorSellingStock'),
        message: t('failedToSellStock', { error: error.message }),
        type: 'error',
        onConfirm: () => setConfirmModal(null)
      });
    } finally {
      setSellingLoading(false);
      // Portfolio state manager handles updates automatically
    }
  };

  const handleSellCrypto = async (symbol, asset, amountToSell) => {
    try {
      setSellingLoading(true);

      // Match crypto holding directly (preserves exchange-specific avgPrice)
      const crypto = asset || assets?.crypto?.find(c => c.symbol === symbol);
      if (!crypto) {
        secureLogger.error('Crypto not found:', symbol);
        return;
      }

      // Get current price
      let priceData = prices[crypto.symbol];
      if (!priceData) {
        // Try to fetch fresh price data before selling
        secureLogger.log('Crypto price data not available, attempting to fetch fresh data...');

        // Fetch fresh prices immediately without debounce
        const cryptoSymbols = [crypto.symbol];
        const requestData = {
          stocks: [],
          crypto: cryptoSymbols,
          exchangeRate: exchangeRate
        };

        try {
          const token = user ? await user.getIdToken() : null;
          const response = await fetch('/api/prices', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(token && { 'Authorization': `Bearer ${token}` })
            },
            body: JSON.stringify({
              ...requestData,
              userId: user?.uid || null
            }),
          });

          if (response.ok) {
            const data = await response.json();
            // Update prices state with fresh data
            updatePrices(data.prices);
            // Get the fresh price data
            priceData = data.prices[crypto.symbol];
          } else if (response.status === 429) {
            secureLogger.warn('Rate limit hit when fetching fresh crypto price data for selling');
            // Don't throw error, just use existing price data if available
            priceData = asset.currentPrice ? { price: asset.currentPrice, currency: 'USD' } : null;
          } else {
            secureLogger.warn(`API error when fetching fresh crypto price data: ${response.status}`);
          }
        } catch (fetchError) {
          secureLogger.error('Error fetching fresh crypto price data:', fetchError);
        }

        // If still no price data after fresh fetch, throw error
        if (!priceData) {
          throw new Error(t('cryptoPriceUnavailable'));
        }
      }

      // Calculate values
      const valueUSD = priceData.price * amountToSell;
      const valueIDR = exchangeRate && exchangeRate > 0 ? valueUSD * exchangeRate : 0;

      // Portfolio state manager will handle asset updates automatically based on transactions

      // Add transaction (SELL) to Firestore
      const now = new Date();
      const formattedDate = now.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });

      const transaction = {
        type: 'sell',
        assetType: 'crypto',
        symbol: crypto.symbol,
        amount: amountToSell,
        price: priceData.price,
        avgPrice: crypto.avgPrice,
        valueIDR,
        valueUSD,
        timestamp: serverTimestamp(), // Use serverTimestamp for consistency
        currency: asset.currency || 'USD',
        date: formattedDate,
        userId: user ? user.uid : null,
        status: 'completed',
        exchange: asset.exchange || null // Add exchange to identify specific holding
      };

      // Save transaction to Firestore
      if (user) {
        await addDoc(collection(db, 'users', user.uid, 'transactions'), transaction);
      }

      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: t('cryptoSuccessfullySold', { amount: amountToSell, symbol: symbol }),
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

      // Force portfolio rebuild and refresh after selling
      setTimeout(async () => {
        await fetchPrices(true);
        rebuildPortfolio();
      }, 500);

    } catch (error) {
      secureLogger.error('Error selling crypto:', error);
      setConfirmModal({
        isOpen: true,
        title: t('errorSellingCrypto'),
        message: t('failedToSellCrypto', { error: error.message }),
        type: 'error',
        onConfirm: () => setConfirmModal(null)
      });
    } finally {
      setSellingLoading(false);
    }
  };

  const handleSellGold = async (ticker, asset, amountToSell) => {
    try {
      setSellingLoading(true);

      const gold = getAsset('gold', ticker);
      if (!gold) return;

      // Enhanced price extraction for gold (handling nested structure)
      let currentPrice = 0;

      // 1. Try exact ticker match
      if (prices[ticker] && prices[ticker].price) {
        currentPrice = prices[ticker].price;
      }
      // 2. Try global gold object (digital/physical logic)
      else if (prices.gold) {
        // Determine subtype from asset (default to digital)
        const subtype = asset.subtype || 'digital';
        let brand = (asset.brand || '').toLowerCase();

        // Extract brand from ticker if not properly set (e.g., GOLD-ANTAM -> antam)
        if (ticker && ticker.includes('-')) {
          const extractedBrand = ticker.split('-')[1]?.toLowerCase();
          if (['antam', 'ubs', 'galeri24'].includes(extractedBrand)) {
            brand = extractedBrand;
          }
        }

        // Auto-detect subtype from ticker
        const effectiveSubtype = ticker?.toUpperCase() === 'GOLD-DIGITAL' ? 'digital' :
          (ticker?.includes('-') && ['ANTAM', 'UBS', 'GALERI24'].includes(ticker.split('-')[1]?.toUpperCase()) ? 'physical' : subtype);

        if (effectiveSubtype === 'digital') {
          currentPrice = prices.gold.digital?.sellPrice || prices.gold.digital?.price || 0;
        } else if (effectiveSubtype === 'physical') {
          if (prices.gold.physical && prices.gold.physical[brand]) {
            currentPrice = prices.gold.physical[brand].price || 0;
          } else {
            currentPrice = prices.gold.digital?.sellPrice || 0; // Fallback
          }
        }
      }
      // 3. Fallback to asset's last known current price
      else if (asset.currentPrice) {
        currentPrice = asset.currentPrice;
      }

      if (!currentPrice || currentPrice <= 0) {
        // Final attempt to refresh
        await performPriceFetch();
        // quick re-check... simplified for brevity, assume fetch might update prices ref
        if (prices.gold?.digital?.sellPrice) currentPrice = prices.gold.digital.sellPrice;
      }

      if (!currentPrice || currentPrice <= 0) throw new Error('Harga emas tidak tersedia');

      const valueIDR = currentPrice * amountToSell;
      const valueUSD = (exchangeRate && exchangeRate > 0) ? valueIDR / exchangeRate : 0;

      const now = new Date();
      const formattedDate = now.toLocaleString('id-ID', {
        day: 'numeric', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      });

      const transaction = {
        type: 'sell',
        assetType: 'gold',
        ticker: ticker.toUpperCase(),
        amount: amountToSell,
        price: currentPrice,
        avgPrice: gold.avgPrice || 0,
        valueIDR,
        valueUSD,
        timestamp: serverTimestamp(),
        currency: 'IDR',
        date: formattedDate,
        userId: user ? user.uid : null,
        status: 'completed',
        broker: asset.broker || null
      };

      if (user) {
        await addDoc(collection(db, 'users', user.uid, 'transactions'), transaction);
      }

      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: `Berhasil menjual ${amountToSell}g emas`,
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

      setTimeout(async () => {
        await performPriceFetch();
        rebuildPortfolio();
      }, 500);

    } catch (error) {
      secureLogger.error('Error selling gold:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: 'Gagal menjual emas: ' + error.message,
        type: 'error',
        onConfirm: () => setConfirmModal(null)
      });
    } finally {
      setSellingLoading(false);
    }
  };



  const handleWithdrawCash = async (ticker, asset, amountToWithdraw) => {
    try {
      setSellingLoading(true);

      // Save transaction (SELL/WITHDRAW) to Firestore
      const now = new Date();
      const formattedDate = now.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit'
      });

      const transactionData = {
        type: 'sell', // Use 'sell' logic for withdrawal (subtracts amount)
        ticker: ticker, // Bank Name
        assetType: 'cash',
        amount: amountToWithdraw,
        price: 1,
        avgPrice: 1,
        valueIDR: amountToWithdraw,
        valueUSD: exchangeRate && exchangeRate > 0 ? amountToWithdraw / exchangeRate : 0,
        timestamp: serverTimestamp(),
        currency: 'IDR',
        date: formattedDate,
        userId: user ? user.uid : null,
        status: 'completed',
        description: 'Cash withdrawal'
      };

      if (user) {
        const docRef = await addDoc(collection(db, 'users', user.uid, 'transactions'), transactionData);
        secureLogger.log('Cash withdrawal transaction saved with ID:', docRef.id);
      }

      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: `Berhasil menarik ${formatIDR(amountToWithdraw)} dari ${ticker}`,
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

      // Force portfolio rebuild
      setTimeout(async () => {
        rebuildPortfolio();
      }, 500);

    } catch (error) {
      secureLogger.error('Error withdrawing cash:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: error.message,
        type: 'error',
        onConfirm: () => setConfirmModal(null)
      });
    } finally {
      setSellingLoading(false);
    }
  };


  // Handle cash updates
  const updateCash = async (ticker, updatedAsset) => {
    secureLogger.log('updateCash called for:', ticker, updatedAsset.amount);
    try {
      if (!user) return;

      const newAmount = parseFloat(updatedAsset.amount);
      const currentAsset = assets?.cash?.find(c => c.ticker === ticker);
      const currentAmount = currentAsset ? parseFloat(currentAsset.amount) : 0;

      if (isNaN(newAmount) || newAmount < 0) {
        throw new Error('Invalid amount');
      }

      const diff = newAmount - currentAmount;
      if (Math.abs(diff) < 0.01) return; // No change

      const type = diff > 0 ? 'buy' : 'sell'; // buy=Deposit, sell=Withdraw
      const amount = Math.abs(diff);

      const transaction = {
        assetType: 'cash',
        ticker: ticker.toUpperCase(),
        type: type,
        amount: amount,
        price: 1,
        total: amount,
        userId: user.uid,
        timestamp: serverTimestamp(),
        description: 'Manual Balance Correction'
      };

      await addDoc(collection(db, 'users', user.uid, 'transactions'), transaction);

      // Show success
      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: `Saldo ${ticker} berhasil diperbarui`,
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

      // Refresh
      setTimeout(() => rebuildPortfolio(), 500);

    } catch (error) {
      secureLogger.error('Error updating cash:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: 'Gagal memperbarui saldo: ' + error.message,
        type: 'error',
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const deleteCash = async (ticker) => {
    try {
      secureLogger.log('DELETE cash:', ticker);

      // Check if cash asset exists
      // const cash = getAsset('cash', ticker); // getAsset might need update

      // Get actual cash asset data so delete transaction shows value in history
      const cashAsset = assets?.cash?.find(c => c.ticker?.toUpperCase() === ticker.toUpperCase());
      const deletedAmount = cashAsset?.amount || 0;
      const deletedValueIDR = cashAsset?.portoIDR || cashAsset?.porto || deletedAmount;
      const deletedValueUSD = cashAsset?.portoUSD || (exchangeRate && exchangeRate > 0 ? deletedAmount / exchangeRate : 0);

      // Add delete transaction to Firestore
      const deleteTransaction = {
        assetType: 'cash',
        ticker: ticker.toUpperCase(), // Bank Name
        type: 'delete',
        amount: deletedAmount,
        price: 1,
        total: deletedAmount,
        valueIDR: deletedValueIDR,
        valueUSD: deletedValueUSD,
        currency: 'IDR',
        userId: user.uid,
        timestamp: serverTimestamp(),
        description: 'Asset deleted by user'
      };

      await addDoc(collection(db, 'users', user.uid, 'transactions'), deleteTransaction);

      // Show success notification
      setConfirmModal({
        isOpen: true,
        title: t('success'),
        message: t('assetSuccessfullyDeleted', { asset: ticker }),
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error deleting cash:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: t('failedToDeleteAsset', { error: error.message }),
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  const handleResetPortfolio = async () => {
    try {
      if (!user) return;

      setResetStatus(t('initializingReset') || 'Initializing reset...');
      setResetProgress(5);

      // 1. Delete all transactions from Firestore using Batch (FAST)
      const transactionsRef = collection(db, 'users', user.uid, 'transactions');
      const transactionsSnapshot = await getDocs(transactionsRef);
      const totalDocs = transactionsSnapshot.docs.length;

      setResetStatus(`Deleting ${totalDocs} transactions...`);
      setResetProgress(10);

      if (totalDocs > 0) {
        const batchSize = 500;
        const chunks = [];

        // Chunk docs into 500s
        for (let i = 0; i < totalDocs; i += batchSize) {
          chunks.push(transactionsSnapshot.docs.slice(i, i + batchSize));
        }

        // Process batches
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const batch = writeBatch(db);

          chunk.forEach(docSnap => {
            batch.delete(docSnap.ref);
          });

          await batch.commit();

          // Update progress
          const processed = Math.min((i + 1) * batchSize, totalDocs);
          const progress = 10 + (processed / totalDocs * 80); // 10% to 90%
          setResetProgress(progress);
          setResetStatus(`Deleted ${processed} of ${totalDocs} items...`);
        }
      }

      setResetProgress(95);
      setResetStatus('Clearing portfolio data...');

      // 2. Clear portfolio state and save empty portfolio
      const emptyPortfolio = { stocks: [], crypto: [], gold: [], cash: [] };
      reset(); // Reset local state first
      initializePortfolio(emptyPortfolio);
      await saveUserPortfolio(emptyPortfolio);

      // 3. Clear local transactions state
      updateTransactions([]);

      setResetProgress(100);
      setResetStatus('Complete!');

      // Small delay to show 100%
      await new Promise(resolve => setTimeout(resolve, 500));

      setResetProgress(0);
      setResetStatus('');
      setIsSettingsOpen(false); // Close settings manually since modal handles its own open state usually

      setConfirmModal({
        isOpen: true,
        title: t('success') || 'Success',
        message: t('portfolioResetSuccess') || 'Portfolio reset successfully',
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });

    } catch (error) {
      secureLogger.error('Error resetting portfolio:', error);
      setResetProgress(0);
      setResetStatus('');
      setConfirmModal({
        isOpen: true,
        title: t('error') || 'Error',
        message: t('portfolioResetFailed') || 'Failed to reset portfolio',
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  // Backup Portfolio to JSON
  const handleBackup = useCallback(async () => {
    // 1. Check if prices are currently updating
    if (pricesLoading) {
      secureLogger.log('Handling Backup blocked: Prices are currently updating. Queueing backup...');
      setPendingBackup(true); // Queue the backup
      setConfirmModal({
        isOpen: true,
        title: t('pleaseWait') || 'Mohon Tunggu',
        message: language === 'en'
          ? 'Prices are updating. Backup will start automatically when finished.'
          : 'Harga sedang diperbarui. Backup akan otomatis berjalan setelah selesai.',
        type: 'info',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
      return;
    }

    try {
      setResetStatus('Preparing backup data...');
      setResetProgress(10);

      if (!user) {
        throw new Error('User not authenticated');
      }

      // Fetch ALL transactions directly from Firestore to ensure completeness
      // This solves the issue of incomplete backups due to partial local state
      const transactionsRef = collection(db, 'users', user.uid, 'transactions');
      const q = query(transactionsRef, orderBy('timestamp', 'desc'));
      const snapshot = await getDocs(q);

      setResetStatus('Processing transactions...');
      setResetProgress(30);

      const allTransactions = snapshot.docs.map(doc => {
        const data = doc.data();
        const timestamp = data.timestamp;
        const timestampISO = timestamp ? (timestamp.toDate ? timestamp.toDate().toISOString() : timestamp) : new Date().toISOString();

        return {
          id: doc.id,
          ...data,
          timestamp: timestampISO
        };
      });

      // Simulate async preparation if dataset is large, or just for UX smoothness
      await new Promise(resolve => setTimeout(resolve, 200));

      const backupData = {
        version: '2.1',
        exportedAt: new Date().toISOString(),
        metadata: {
          exchangeRate: (exchangeRate && exchangeRate > 0) ? exchangeRate : null,
          generatedBy: 'PortSyncro',
          schema: 'full_portfolio_and_transactions'
        },
        portfolio: assets,
        transactions: allTransactions
      };

      setResetProgress(50);
      setResetStatus('Generating file...');

      await new Promise(resolve => setTimeout(resolve, 300));

      const blob = new Blob([JSON.stringify(backupData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `portsyncro_backup_${new Date().toISOString().split('T')[0]}.json`;

      setResetProgress(80);
      setResetStatus('Downloading...');

      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      setResetProgress(100);
      setResetStatus('Complete!');

      // Delay before closing
      await new Promise(resolve => setTimeout(resolve, 500));
      setResetProgress(0);
      setResetStatus('');

      setConfirmModal({
        isOpen: true,
        title: t('success') || 'Success',
        message: language === 'en' ? 'Portfolio backed up successfully' : 'Portfolio berhasil di-backup',
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    } catch (error) {
      secureLogger.error('Backup error:', error);
      setResetProgress(0);
      setResetStatus('');

      setConfirmModal({
        isOpen: true,
        title: t('error') || 'Error',
        message: language === 'en' ? `Failed to backup portfolio: ${error.message}` : `Gagal backup portfolio: ${error.message}`,
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  }, [pricesLoading, user, assets, t, language, exchangeRate]);

  // Restore Portfolio from JSON (supports legacy format)
  const handleRestore = useCallback(async (file) => {
    // 1. Check if prices are currently updating
    if (pricesLoading) {
      secureLogger.log('Handling Restore blocked: Prices are currently updating. Queueing restore...');
      setPendingRestore(file); // Queue the restore with file
      setConfirmModal({
        isOpen: true,
        title: t('pleaseWait') || 'Mohon Tunggu',
        message: language === 'en'
          ? 'Prices are updating. Restore will start automatically when finished.'
          : 'Harga sedang diperbarui. Restore akan otomatis berjalan setelah selesai.',
        type: 'info',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
      return;
    }

    // Set flag to prevent race condition with Firestore listener
    restoreInProgressRef.current = true;

    try {
      const MAX_BACKUP_BYTES = 10 * 1024 * 1024; // 10MB safety ceiling
      if (typeof file?.size === 'number' && file.size > MAX_BACKUP_BYTES) {
        throw new Error('Backup file too large (max 10MB)');
      }
      const text = await file.text();
      const data = JSON.parse(text);
      if (!data || typeof data !== 'object') {
        throw new Error('Invalid backup format');
      }

      const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

      // FIX: Pre-seed prices from backup to support "Manual" assets or offline assets
      // This ensures that assets with prices that cannot be fetched from API 
      // (like manual inputs) still display their value after restore
      if (data.portfolio && (data.portfolio.stocks || data.portfolio.crypto)) {
        secureLogger.log('Restore: Seeding prices from backup portfolio...');
        const seedPrices = { ...prices }; // Start with current or empty
        let seededCount = 0;

        // Seed stocks
        (Array.isArray(data.portfolio.stocks) ? data.portfolio.stocks : []).forEach(stock => {
          if (stock && Number.isFinite(stock.currentPrice) && stock.currentPrice > 0 && typeof stock.ticker === 'string') {
            const cleanTicker = stock.ticker.trim().toUpperCase();
            if (!cleanTicker || FORBIDDEN_KEYS.has(cleanTicker.toLowerCase())) return;
            // Try to match default key logic
            const key = stock.market === 'US' ? cleanTicker : (cleanTicker.endsWith('.JK') ? cleanTicker : `${cleanTicker}.JK`);
            if (FORBIDDEN_KEYS.has(key.toLowerCase())) return;

            Object.defineProperty(seedPrices, key, {
              value: {
                price: stock.currentPrice,
                change: 0,
                changeTime: '24h',
                currency: stock.currency || (stock.market === 'US' ? 'USD' : 'IDR'),
                lastUpdate: new Date().toISOString(),
                fromBackup: true // Flag to indicate source
              },
              enumerable: true,
              configurable: true,
              writable: true
            });
            seededCount++;
          }
        });

        // Seed crypto
        (Array.isArray(data.portfolio.crypto) ? data.portfolio.crypto : []).forEach(crypto => {
          if (crypto && Number.isFinite(crypto.currentPrice) && crypto.currentPrice > 0 && typeof crypto.symbol === 'string') {
            const cleanSymbol = crypto.symbol.trim().toUpperCase();
            if (!cleanSymbol || FORBIDDEN_KEYS.has(cleanSymbol.toLowerCase())) return;

            Object.defineProperty(seedPrices, cleanSymbol, {
              value: {
                price: crypto.currentPrice,
                change: 0,
                changeTime: '24h',
                currency: 'USD',
                lastUpdate: new Date().toISOString(),
                fromBackup: true
              },
              enumerable: true,
              configurable: true,
              writable: true
            });
            seededCount++;
          }
        });

        if (seededCount > 0) {
          updatePrices(seedPrices);
          secureLogger.log(`Restore: Prices seeded from backup (${seededCount} assets).`);
        }
      }

      // Ensure we have a valid live (or backup metadata) exchange rate before processing
      let currentExchangeRate = exchangeRate && exchangeRate > 0 ? exchangeRate : 0;
      if (currentExchangeRate <= 0) {
        secureLogger.log('Restore: Exchange rate missing, fetching live rate...');
        try {
          const rateData = await fetchExchangeRate();
          if (rateData && rateData.rate > 0) {
            currentExchangeRate = rateData.rate;
            updateExchangeRate(currentExchangeRate); // Update state too
          }
        } catch (e) {
          secureLogger.error('Restore: Error fetching live exchange rate', e);
        }
        if (currentExchangeRate <= 0 && data?.metadata?.exchangeRate > 0) {
          currentExchangeRate = data.metadata.exchangeRate;
          secureLogger.log('Restore: Using exchange rate stored in backup metadata');
        }
      }
      secureLogger.log('Restore: Using exchange rate:', currentExchangeRate);

      let transactionsData = [];

      // Check if it's new format (v2.x or object with portfolio & transactions) or legacy format
      if ((data.version?.startsWith('2.') || (data.portfolio && Array.isArray(data.transactions))) && data.portfolio) {
        // New format - use transactions directly
        transactionsData = data.transactions || [];
      } else if (Array.isArray(data)) {
        // Legacy format - convert to transaction format
        const now = new Date();
        const formattedDate = now.toLocaleString('id-ID', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit'
        });

        data.forEach(item => {
          if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.name !== 'string' || !item.name.trim()) {
            return;
          }
          if (item.category === 'stock') {
            // Convert legacy stock to transaction
            const isUS = item.market === 'us' || item.market === 'US';
            const avgPrice = item.avgPrice ? parseFloat(item.avgPrice) : 0;
            let shareCount = 0;

            // Robustly parse quantity/amount fields
            const rawQty = item.qty ? parseFloat(item.qty) : 0;
            const rawLots = item.lots ? parseFloat(item.lots) : 0;
            const rawAmount = item.amount ? parseFloat(item.amount) : 0;
            const currentPrice = item.currentPrice ? parseFloat(item.currentPrice) : avgPrice;

            // IMPORTANT: Legacy format interpretation
            // For IDX stocks: qty is in LOTS (not shares!)
            // Proof: qty: 303, avgPrice: 199, amount: 6120600
            //        303 lots × 100 shares × Rp202 = Rp6,120,600 ✓
            // For US stocks: qty is fractional shares

            if (isUS) {
              // US stocks: qty is in fractional shares directly
              if (rawQty > 0) {
                shareCount = rawQty;
              } else if (rawAmount > 0 && avgPrice > 0) {
                // Fallback: calculate from total value
                shareCount = rawAmount / avgPrice;
              }
            } else {
              // IDX stocks: qty is in LOTS, need to multiply by 100 to get shares
              if (rawQty > 0) {
                shareCount = rawQty * 100; // Convert lots to shares
              } else if (rawLots > 0) {
                shareCount = rawLots * 100;
              } else if (rawAmount > 0 && currentPrice > 0) {
                // Fallback: Calculate shareCount from current market value
                // amount = currentPrice × shares → shares = amount / currentPrice
                shareCount = rawAmount / currentPrice;
              }
            }

            // Calculate values and correct price logic
            let valueIDR, valueUSD, txPrice;

            if (isUS) {
              // US stock - price logic
              // Check if avgPrice is likely IDR (e.g. > 1000 and avgPriceUsd exists or logic dictates)
              const legacyPriceIsIDR = avgPrice > 1000; // Heuristic: US stocks rarely > $1000/share unless BRK.A, but common in IDR
              const avgPriceUsd = item.avgPriceUsd ? parseFloat(item.avgPriceUsd) : 0;

              if (avgPriceUsd > 0) {
                // Use explicit USD price if available
                txPrice = avgPriceUsd;
              } else if (legacyPriceIsIDR && currentExchangeRate && currentExchangeRate > 0) {
                // Convert IDR price to USD
                txPrice = avgPrice / currentExchangeRate;
              } else {
                // Assume it's already USD
                txPrice = avgPrice;
              }

              valueUSD = txPrice * shareCount;
              valueIDR = currentExchangeRate && currentExchangeRate > 0 ? valueUSD * currentExchangeRate : rawAmount;
            } else {
              // IDX stock - price is in IDR (per share)
              txPrice = avgPrice;
              valueIDR = avgPrice * shareCount;
              valueUSD = currentExchangeRate && currentExchangeRate > 0 ? valueIDR / currentExchangeRate : 0;
            }

            secureLogger.log(`Legacy restore stock: ${item.name}, isUS: ${isUS}, rawQty: ${rawQty}, shareCount: ${shareCount}, avgPrice: ${avgPrice}, txPrice: ${txPrice}`);

            if (shareCount > 0) {
              transactionsData.push({
                type: 'buy',
                assetType: 'stock',
                ticker: item.name.toUpperCase(),
                amount: shareCount, // Amount in shares
                price: txPrice, // Store correctly converted price
                valueIDR: valueIDR,
                valueUSD: valueUSD,
                date: formattedDate,
                currency: isUS ? 'USD' : 'IDR',
                market: isUS ? 'US' : 'IDX',
                status: 'completed',
                userId: user?.uid,
                broker: item.source || null,
                legacy_imported: true
              });
            }
          } else if (item.category === 'crypto') {
            // Convert legacy crypto to transaction
            // Extract symbol from name (e.g., "Koin Pintu (PTU)" -> "PTU", "BTC" -> "BTC")
            let symbol = item.name;
            const match = item.name.match(/\(([^)]+)\)/);
            if (match) {
              symbol = match[1];
            }

            // For crypto, qty is the actual amount of crypto units
            const rawQty = item.qty ? parseFloat(item.qty) : 0;
            let avgPrice = item.avgPrice ? parseFloat(item.avgPrice) : 0;
            const rawTotalValue = item.amount ? parseFloat(item.amount) : 0;
            const currentPrice = item.currentPrice ? parseFloat(item.currentPrice) : 0;

            let amount = rawQty;

            // Fallback: Calculate amount from current market value if qty is missing/zero
            if ((!amount || amount === 0) && rawTotalValue > 0 && currentPrice > 0) {
              amount = rawTotalValue / currentPrice;
            }

            // Crypto price logic - Legacy avgPrice is almost always in IDR for Indonesian users
            let txPrice, totalValueUSD, totalValueIDR;

            // IMPORTANT: Handle avgPrice = 0 case (like BNB in legacy format)
            // If avgPrice is 0 but we have the total value (amount field) and qty,
            // we can estimate the avgPrice (in IDR) as: totalValue / qty
            // This treats the "amount" field as the cost basis in IDR
            if (avgPrice === 0 && rawTotalValue > 0 && amount > 0) {
              // Estimate avgPrice from total value and quantity
              avgPrice = rawTotalValue / amount; // This gives IDR price per unit
              secureLogger.log(`Estimated avgPrice for ${symbol}: ${avgPrice} IDR (from amount ${rawTotalValue} / qty ${amount})`);
            }

            // Determine if avgPrice is in IDR or USD
            // Legacy format from Indonesian apps (Pintu, Tokocrypto, etc.) uses IDR
            // avgPrice > 100 is likely IDR (even cheap coins like PTU at Rp2644)
            const avgPriceUsd = item.avgPriceUsd ? parseFloat(item.avgPriceUsd) : 0;

            if (avgPriceUsd > 0) {
              // Explicit USD price available
              txPrice = avgPriceUsd;
            } else if (avgPrice > 0 && currentExchangeRate && currentExchangeRate > 0) {
              // Convert IDR avgPrice to USD
              // Legacy avgPrice is in IDR (e.g., BTC at 1,020,037,000 IDR, PTU at 2,644 IDR)
              txPrice = avgPrice / currentExchangeRate;
            } else {
              // Fallback: No cost basis available - set to 0 (P/L will show as N/A)
              txPrice = 0;
            }

            totalValueUSD = txPrice * amount;
            totalValueIDR = currentExchangeRate && currentExchangeRate > 0 ? totalValueUSD * currentExchangeRate : rawTotalValue;

            secureLogger.log(`Legacy restore crypto: ${symbol}, amount: ${amount}, avgPrice (IDR): ${avgPrice}, txPrice (USD): ${txPrice}`);

            if (amount > 0) {
              transactionsData.push({
                type: 'buy',
                assetType: 'crypto',
                symbol: symbol.toUpperCase(),
                amount: amount,
                price: txPrice, // Store USD price
                valueIDR: totalValueIDR,
                valueUSD: totalValueUSD,
                date: formattedDate,
                currency: 'USD',
                status: 'completed',
                userId: user?.uid,
                exchange: item.source || null,
                legacy_imported: true
              });
            }
          } else if (item.category === 'cash') {
            // Convert legacy cash to transaction
            const amount = item.amount ? parseFloat(item.amount) : 0;

            if (amount > 0) {
              transactionsData.push({
                type: 'buy',
                assetType: 'cash',
                ticker: item.name.toUpperCase(),
                amount: amount,
                price: 1,
                valueIDR: amount,
                valueUSD: currentExchangeRate && currentExchangeRate > 0 ? amount / currentExchangeRate : 0,
                date: formattedDate,
                currency: 'IDR',
                status: 'completed',
                userId: user?.uid
              });
            }
          }
        });
      } else {
        throw new Error('Invalid backup format');
      }

      // Sanitize and validate all restored transactions BEFORE clearing existing Firestore data
      const rawTxCount = transactionsData.length;
      const sanitizedEntries = transactionsData
        .slice(0, 10000)
        .map(tx => sanitizeRestoredTransaction(tx, user?.uid || null))
        .filter(Boolean);

      if (rawTxCount > 0 && sanitizedEntries.length === 0) {
        throw new Error('Invalid or corrupted transaction entries in backup');
      }

      // 2. Clear existing data first using Batch (FAST)
      if (user) {
        setResetStatus('Cleaning old data...');
        setResetProgress(10);

        const transactionsRef = collection(db, 'users', user.uid, 'transactions');
        const existingTransactions = await getDocs(transactionsRef);

        if (!existingTransactions.empty) {
          const batchSize = 500;
          const deleteChunks = [];
          const totalDelete = existingTransactions.docs.length;

          for (let i = 0; i < totalDelete; i += batchSize) {
            deleteChunks.push(existingTransactions.docs.slice(i, i + batchSize));
          }

          for (let i = 0; i < deleteChunks.length; i++) {
            const batch = writeBatch(db);
            deleteChunks[i].forEach(docSnap => batch.delete(docSnap.ref));
            await batch.commit();

            // Progress 10 -> 30%
            const processed = Math.min((i + 1) * batchSize, totalDelete);
            const progress = 10 + (processed / totalDelete * 20);
            setResetProgress(progress);
          }
        }

        // Also clear portfolio document
        const emptyPortfolio = { stocks: [], crypto: [], gold: [], cash: [] };
        // reset(); // Clear local - Removed to prevent de-initialization issues
        await saveUserPortfolio(emptyPortfolio);
      }

      setResetProgress(30);
      setResetStatus(`Restoring ${sanitizedEntries.length} transactions...`);

      // 3. Save sanitized transactions to Firestore using Batch (FAST)
      const importedTransactions = [];
      if (user && sanitizedEntries.length > 0) {
        const batchSize = 500;
        const totalRestore = sanitizedEntries.length;
        const chunks = [];

        for (let i = 0; i < totalRestore; i += batchSize) {
          chunks.push(sanitizedEntries.slice(i, i + batchSize));
        }

        for (let i = 0; i < chunks.length; i++) {
          const batch = writeBatch(db);
          const chunk = chunks[i];

          chunk.forEach(({ safeDocId, record, timestamp, isoTimestamp }) => {
            const docId = safeDocId || doc(collection(db, 'users', user.uid, 'transactions')).id;
            const newDocRef = doc(db, 'users', user.uid, 'transactions', docId);

            batch.set(newDocRef, {
              ...record,
              timestamp
            });

            // Capture for local update
            importedTransactions.push({
              ...record,
              id: docId,
              timestamp: isoTimestamp
            });
          });

          await batch.commit();

          // Progress 30 -> 90%
          const processed = Math.min((i + 1) * batchSize, totalRestore);
          const progress = 30 + (processed / totalRestore * 60);
          setResetProgress(progress);
          setResetStatus(`Restored ${processed} of ${totalRestore} items...`);
        }
      }

      setResetStatus('Finalizing...');
      setResetProgress(95);

      // No need to manually updateTransactions(importedTransactions) here
      // The onSnapshot listener (line 578) will automatically pick up the new batches 
      // and call updateTransactions(newTransactions) which triggers rebuildPortfolio()

      // Manually update local state for immediate feedback
      // This ensures the UI updates even if the Firestore listener is slow
      updateTransactions(importedTransactions);

      // Force a rebuild just in case
      setTimeout(() => {
        rebuildPortfolio();

        // Signal that restore is done so we can fetch prices once assets update
        setRestoreComplete(true);
      }, 500);

      setResetProgress(100);
      setResetStatus('Complete!');

      // Small delay
      await new Promise(resolve => setTimeout(resolve, 500));

      setResetProgress(0);
      setResetStatus('');
      setIsSettingsOpen(false);

      // Count items for message
      const stockCount = sanitizedEntries.filter(e => e.record.assetType === 'stock').length;
      const cryptoCount = sanitizedEntries.filter(e => e.record.assetType === 'crypto').length;
      const cashCount = sanitizedEntries.filter(e => e.record.assetType === 'cash').length;
      const goldCount = sanitizedEntries.filter(e => e.record.assetType === 'gold').length;

      setConfirmModal({
        isOpen: true,
        title: t('success') || 'Success',
        message: language === 'en'
          ? `Portfolio restored successfully! ${stockCount} stocks, ${cryptoCount} crypto, ${goldCount} gold, ${cashCount} cash accounts imported. The page will now reload.`
          : `Portfolio berhasil di-restore! ${stockCount} saham, ${cryptoCount} kripto, ${goldCount} emas, ${cashCount} akun kas diimport. Halaman akan dimuat ulang.`,
        type: 'success',
        confirmText: t('ok'),
        onConfirm: () => {
          window.onbeforeunload = null;
          window.location.reload();
        }
      });

      // Portfolio will rebuild automatically from Firebase listener
      // But also trigger manual rebuild after a delay
      setTimeout(() => {
        rebuildPortfolio();
        // Re-enable Firestore listener after restore is fully complete
        restoreInProgressRef.current = false;
      }, 2000);

    } catch (error) {
      // Reset flag on error
      restoreInProgressRef.current = false;

      secureLogger.error('Restore error:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error') || 'Error',
        message: language === 'en' ? `Failed to restore portfolio: ${error.message}` : `Gagal restore portfolio: ${error.message}`,
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  }, [pricesLoading, user, saveUserPortfolio, t, language, exchangeRate, prices, rebuildPortfolio, updateExchangeRate, updatePrices, updateTransactions]);

  // Effect to execute pending Backup/Restore once prices are loaded
  useEffect(() => {
    if (!pricesLoading) {
      const timers = [];
      // Execute Pending Backup
      if (pendingBackup) {
        secureLogger.log('Price update complete, executing queued Backup');
        setPendingBackup(false);
        setConfirmModal(null); // Close waiting modal
        timers.push(setTimeout(() => handleBackup(), 300));
      }

      // Execute Pending Restore
      if (pendingRestore) {
        secureLogger.log('Price update complete, executing queued Restore');
        const file = pendingRestore;
        setPendingRestore(null);
        setConfirmModal(null); // Close waiting modal
        timers.push(setTimeout(() => handleRestore(file), 300));
      }

      return () => {
        timers.forEach(timerId => clearTimeout(timerId));
      };
    }
  }, [pricesLoading, pendingBackup, pendingRestore, handleBackup, handleRestore]);

  if (authLoading || !user) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-[#0d1117] flex items-center justify-center">
        <Head>
          <title>PortSyncro</title>
        </Head>
        <div className="text-center space-y-3" role="status" aria-live="polite">
          <div className="w-10 h-10 border-4 border-blue-600 border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-sm text-gray-500 dark:text-gray-400 font-medium">{t('loading') || 'Loading...'}</p>
        </div>
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <div className="min-h-screen bg-gray-50 dark:bg-[#0d1117] text-gray-900 dark:text-white font-sans selection:bg-blue-500/30">
        <Head>
          <title>{`PortSyncro | ${t('tagline')}`}</title>
          <meta name="description" content={t('tagline')} />
        </Head>

        {/* Header - Sticky & Blurred - Unified Pro Navbar */}
        <header className="sticky top-0 z-40 w-full bg-white/95 dark:bg-[#0d1117]/95 backdrop-blur-xl border-b border-gray-200 dark:border-gray-800 transition-all duration-300 safe-area-top shadow-sm">
          <div className="container mx-auto px-3 sm:px-4 h-14 sm:h-16 flex items-center justify-between gap-2 sm:gap-4">
            {/* Left: Brand Logo & Desktop Navigation */}
            <div className="flex items-center gap-3 lg:gap-4 shrink-0">
              <div className="flex items-center gap-2 sm:gap-2.5">
                <div className="w-8 h-8 sm:w-9 sm:h-9 bg-gradient-to-br from-blue-600 to-indigo-600 rounded-xl flex items-center justify-center shadow-lg shadow-blue-900/20 shrink-0">
                  <svg className="w-4 h-4 sm:w-5 sm:h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" />
                  </svg>
                </div>
                <div className="flex flex-col justify-center">
                  <span className="text-base sm:text-lg font-bold tracking-tight text-gray-900 dark:text-white leading-tight">PortSyncro</span>
                  <span className="text-[9px] font-medium text-gray-400 leading-tight hidden xl:block">{t('tagline')}</span>
                </div>
              </div>

              {/* Desktop Divider */}
              <div className="h-5 w-px bg-gray-200 dark:bg-gray-800 hidden md:block"></div>

              {/* Desktop Primary Navigation Tabs */}
              <nav className="hidden md:flex items-center p-1 bg-gray-100 dark:bg-[#161b22] border border-gray-200/80 dark:border-gray-800 rounded-xl">
                {[
                  { id: 'portfolio', label: t('portfolio'), icon: <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" /></svg> },
                  { id: 'add', label: t('addAsset'), icon: <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg> },
                  { id: 'history', label: t('history'), icon: <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg> }
                ].map(tab => {
                  const isActive = activeTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setActiveTab(tab.id)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                        isActive
                          ? 'bg-blue-600 text-white shadow-sm'
                          : 'text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white hover:bg-white/60 dark:hover:bg-gray-800/60'
                      }`}
                    >
                      {tab.icon}
                      <span>{tab.label}</span>
                    </button>
                  );
                })}

                {/* Sembunyikan / Tampilkan Ringkasan Toggle (Desktop) */}
                {activeTab === 'portfolio' && (
                  <>
                    <div className="h-4 w-px bg-gray-300 dark:bg-gray-700 mx-1"></div>
                    <button
                      type="button"
                      onClick={() => setHeaderCollapsedWithPersistence(!isHeaderCollapsed)}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                        isHeaderCollapsed
                          ? 'bg-gray-200 dark:bg-gray-800 text-gray-800 dark:text-gray-200 hover:bg-gray-300 dark:hover:bg-gray-700 shadow-sm border border-gray-300 dark:border-gray-700'
                          : 'text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white hover:bg-white/60 dark:hover:bg-gray-800/60'
                      }`}
                      title={isHeaderCollapsed ? (t('expandCards') || 'Tampilkan Menu & Ringkasan') : (t('hideCards') || 'Sembunyikan Menu & Ringkasan')}
                      aria-label={isHeaderCollapsed ? (t('expandCards') || 'Tampilkan Menu & Ringkasan') : (t('hideCards') || 'Sembunyikan Menu & Ringkasan')}
                    >
                      {isHeaderCollapsed ? (
                        <>
                          <FiEye className="w-3.5 h-3.5 text-blue-500" />
                          <span>{t('show') || 'Tampilkan'}</span>
                        </>
                      ) : (
                        <>
                          <FiEyeOff className="w-3.5 h-3.5" />
                          <span>{t('hide') || 'Sembunyikan'}</span>
                        </>
                      )}
                    </button>
                  </>
                )}
              </nav>
            </div>

            {/* Center: Search Bar */}
            <div className="flex-1 min-w-[120px] xs:min-w-[140px] max-w-[160px] xs:max-w-[200px] sm:max-w-xs md:max-w-sm lg:max-w-md mx-1 sm:mx-2">
              <div className="relative group w-full">
                <div className="absolute inset-y-0 left-0 pl-2.5 sm:pl-3 flex items-center pointer-events-none text-gray-400 group-focus-within:text-blue-500 transition-colors">
                  <FiSearch className="w-3.5 h-3.5" />
                </div>
                <label htmlFor="top-navbar-search" className="sr-only">{t('search') || 'Search'}</label>
                <input
                  id="top-navbar-search"
                  name="top-navbar-search"
                  type="text"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    if (activeTab !== 'portfolio') {
                      setActiveTab('portfolio');
                    }
                  }}
                  placeholder={t('searchPlaceholder') || (language === 'en' ? 'Search...' : 'Cari...')}
                  className="w-full bg-gray-100/90 dark:bg-[#161b22] hover:bg-gray-100 dark:hover:bg-[#1c222c] focus:bg-white dark:focus:bg-[#0d1117] text-gray-900 dark:text-white pl-7 sm:pl-8 pr-6 sm:pr-7 py-1.5 text-xs rounded-xl border border-gray-200/80 dark:border-gray-800 focus:border-blue-500 dark:focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none transition-all placeholder:text-gray-400 dark:placeholder:text-gray-500"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="absolute inset-y-0 right-0 pr-2.5 flex items-center text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
                    title={t('clear') || "Hapus pencarian"}
                    aria-label="Clear search"
                  >
                    <FiX className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <div className="absolute inset-y-0 right-0 pr-2.5 hidden md:flex items-center pointer-events-none">
                    <kbd className="text-[9px] font-mono text-gray-400 bg-gray-200/70 dark:bg-gray-800/80 px-1.5 py-0.5 rounded border border-gray-300/80 dark:border-gray-700">
                      /
                    </kbd>
                  </div>
                )}
              </div>
            </div>

            {/* Right: Live USD Chip, Settings, User Profile, Logout */}
            <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">

              {/* Live USD/IDR Currency Indicator (Desktop) */}
              <button
                type="button"
                onClick={handleRefreshExchangeRate}
                className="hidden lg:flex items-center gap-1.5 px-2.5 py-1.5 bg-gray-100/90 dark:bg-[#161b22] hover:bg-gray-200/80 dark:hover:bg-gray-800 rounded-xl text-xs font-mono text-gray-600 dark:text-gray-300 border border-gray-200/80 dark:border-gray-800 transition-all active:scale-95"
                title={exchangeRate > 0 ? `1 USD ≈ ${formatIDR(exchangeRate)} (${language === 'en' ? 'Click to refresh USD rate' : 'Klik untuk perbarui kurs USD'})` : (language === 'en' ? 'Fetching live USD rate...' : 'Memuat kurs USD live...')}
                aria-label={exchangeRate > 0 ? `1 USD equals ${formatIDR(exchangeRate)}` : 'Loading USD exchange rate'}
              >
                <span className={`w-1.5 h-1.5 rounded-full ${exchangeRate > 0 ? 'bg-emerald-500 animate-pulse' : 'bg-amber-400 animate-pulse'}`}></span>
                <span className="font-semibold">
                  1 USD ≈ {exchangeRate > 0 ? formatIDR(exchangeRate) : '...'}
                </span>
              </button>

              {/* Settings Button */}
              <button
                type="button"
                onClick={() => setIsSettingsOpen(true)}
                className="p-2 text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-800 rounded-xl transition-all border border-transparent hover:border-gray-200 dark:hover:border-gray-700"
                title={t('settings') || "Settings"}
              >
                <FiSettings className="w-4 h-4" />
              </button>

              <div className="h-5 w-px bg-gray-200 dark:bg-gray-800 hidden sm:block"></div>

              {/* User Avatar & Name Badge (Interactive with Dropdown for Mobile & Desktop) */}
              <div className="relative" ref={userMenuRef}>
                <button
                  type="button"
                  onClick={() => setIsUserMenuOpen(prev => !prev)}
                  className="flex items-center gap-1.5 sm:gap-2 p-1 sm:px-2 sm:py-1 rounded-xl hover:bg-gray-100 dark:hover:bg-gray-800 transition-all border border-transparent hover:border-gray-200 dark:hover:border-gray-700 active:scale-95 group focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                  aria-expanded={isUserMenuOpen}
                  aria-label="User profile menu"
                  title={user?.email || "User profile"}
                >
                  <div className="w-7 h-7 rounded-full bg-gradient-to-tr from-blue-600 to-indigo-500 flex items-center justify-center text-white text-xs font-bold shadow-sm shrink-0 group-hover:ring-2 ring-blue-500/40 transition-all">
                    {(user?.email || 'U')[0].toUpperCase()}
                  </div>
                  <span className="text-xs font-semibold text-gray-700 dark:text-gray-200 truncate max-w-[100px] sm:max-w-[130px] hidden sm:inline">
                    {user?.email?.split('@')[0]}
                  </span>
                </button>

                {/* User Profile Popover / Dropdown Menu */}
                {isUserMenuOpen && (
                  <div className="absolute right-0 mt-2 w-64 bg-white dark:bg-[#161b22] rounded-2xl shadow-2xl border border-gray-200 dark:border-gray-800 py-3 px-3 z-50 animate-fade-in">
                    <div className="flex items-center gap-2.5 pb-3 border-b border-gray-100 dark:border-gray-800">
                      <div className="w-9 h-9 rounded-full bg-gradient-to-tr from-blue-600 to-indigo-500 flex items-center justify-center text-white text-sm font-bold shadow-sm shrink-0">
                        {(user?.email || 'U')[0].toUpperCase()}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-bold text-gray-900 dark:text-white truncate" title={user?.email}>
                          {user?.email || 'Pengguna'}
                        </p>
                        <p className="text-[10px] text-emerald-500 font-medium flex items-center gap-1 mt-0.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                          <span>Online • PortSyncro</span>
                        </p>
                      </div>
                    </div>

                    <div className="pt-2 space-y-1">
                      <button
                        type="button"
                        onClick={() => {
                          setIsUserMenuOpen(false);
                          setIsSettingsOpen(true);
                        }}
                        className="w-full flex items-center gap-2.5 px-2.5 py-2 text-xs font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-xl transition-all text-left"
                      >
                        <FiSettings className="w-4 h-4 text-gray-400" />
                        <span>{t('settings') || 'Pengaturan'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setIsUserMenuOpen(false);
                          logout();
                        }}
                        className="w-full flex items-center gap-2.5 px-2.5 py-2 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/20 rounded-xl transition-all text-left"
                      >
                        <FiLogOut className="w-4 h-4" />
                        <span>{t('logout') || 'Keluar'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Logout Button */}
              <button
                type="button"
                onClick={logout}
                className="p-2 text-gray-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/20 rounded-xl transition-all"
                title={t('logout')}
              >
                <FiLogOut className="w-4 h-4" />
              </button>
            </div>
          </div>
        </header>

        <main className="container mx-auto px-3 sm:px-4 py-4 sm:py-8 pb-24 sm:pb-20">

          {/* Mobile-Only Navigation Controls (Desktop uses top navbar) */}
          {isHeaderCollapsed ? (
            <div className="sticky top-14 sm:top-16 z-30 flex md:hidden justify-center mb-3 sm:mb-6 -mx-3 sm:-mx-4 px-3 sm:px-4 py-1 pointer-events-none transition-all duration-300">
              <button
                type="button"
                onClick={() => setHeaderCollapsedWithPersistence(false)}
                className="pointer-events-auto px-4 py-2 bg-white/95 dark:bg-[#161b22]/95 hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-900 dark:text-white rounded-full text-xs font-bold shadow-xl shadow-black/10 dark:shadow-black/40 backdrop-blur-xl flex items-center gap-2 sm:gap-2.5 transition-all duration-200 active:scale-95 border border-gray-200 dark:border-gray-700 group"
                title={t('expandMenu') || (language === 'en' ? 'Expand Menu' : 'Buka Menu')}
                aria-label={t('expandMenu') || (language === 'en' ? 'Expand Menu' : 'Buka Menu')}
              >
                <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse"></span>
                <span className="font-bold text-gray-800 dark:text-gray-100">
                  {activeTab === 'portfolio' ? t('portfolio') : activeTab === 'add' ? t('addAsset') : t('history')}
                </span>
                {activeTab === 'portfolio' && (
                  <>
                    <span className="text-gray-400">•</span>
                    <span className="text-blue-600 dark:text-blue-400 font-semibold">{t('all') || 'Semua'} ({totalAssetCount})</span>
                  </>
                )}
                <FiChevronDown className="w-3.5 h-3.5 text-gray-400 group-hover:text-blue-500 transition-transform group-hover:translate-y-0.5" />
              </button>
            </div>
          ) : (
            <div className="sticky top-14 sm:top-16 z-30 flex md:hidden items-center justify-center mb-4 sm:mb-6 -mx-3 sm:-mx-4 px-3 sm:px-4 py-2 bg-gray-50/90 dark:bg-[#0d1117]/90 backdrop-blur-xl transition-all duration-300">
              <div className="flex items-center justify-between sm:justify-center gap-2 w-full sm:w-auto">
                {/* Navigation Tabs Pill (Contains ONLY the 3 page views) */}
                <div className="flex items-center p-1 bg-white dark:bg-[#161b22] border border-gray-200 dark:border-gray-800 rounded-xl shadow-lg shadow-black/5 dark:shadow-black/20 flex-1 sm:flex-none">
                  {[
                    { id: 'portfolio', label: t('portfolio'), mobileLabel: t('portfolio'), icon: <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" /></svg> },
                    { id: 'add', label: t('addAsset'), mobileLabel: t('add'), icon: <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" /></svg> },
                    { id: 'history', label: t('history'), mobileLabel: t('history'), icon: <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg> }
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      onClick={() => setActiveTab(tab.id)}
                      className={`
                         relative flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold transition-all duration-300 flex-1 sm:flex-none min-w-0
                         ${activeTab === tab.id
                          ? 'text-white bg-blue-600 shadow-md shadow-blue-900/20'
                          : 'text-gray-500 hover:text-gray-900 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-[#0d1117]'}
                       `}
                    >
                      {tab.icon}
                      <span className="hidden xs:inline sm:hidden">{tab.mobileLabel}</span>
                      <span className="hidden sm:inline">{tab.label}</span>
                    </button>
                  ))}
                </div>

                {/* Minimize / Collapse Button (Mobile) */}
                <button
                  type="button"
                  onClick={() => setHeaderCollapsedWithPersistence(true)}
                  className="p-2 sm:px-3 bg-white dark:bg-[#161b22] hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white border border-gray-200 dark:border-gray-800 rounded-xl shadow-lg shadow-black/5 dark:shadow-black/20 transition-all flex items-center justify-center gap-1 shrink-0 text-xs font-semibold active:scale-95 group touch-target-sm"
                  title={t('minimizeMenu') || (language === 'en' ? 'Collapse Menu' : 'Ringkas')}
                  aria-label={t('minimizeMenu') || (language === 'en' ? 'Collapse Menu' : 'Ringkas')}
                >
                  <FiChevronUp className="w-4 h-4 text-gray-400 group-hover:text-blue-500 transition-transform group-hover:-translate-y-0.5" />
                  <span className="hidden xs:inline text-[11px] font-semibold text-gray-500 dark:text-gray-400">
                    {t('minimize') || (language === 'en' ? 'Minimize' : 'Ringkas')}
                  </span>
                </button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="flex flex-col items-center justify-center py-20">
              <div className="w-16 h-16 border-4 border-blue-600 border-t-white/20 rounded-full animate-spin mb-6"></div>
              <p className="text-gray-400 font-medium animate-pulse">{t('loadingPortfolio')}</p>
            </div>
          ) : (
            <div className="animate-fade-in-up">
              {activeTab === 'add' ? (
                <div className="space-y-4 sm:space-y-8 max-w-6xl mx-auto">
                  <div className="text-center space-y-1 sm:space-y-2">
                    <h2 className="text-xl sm:text-3xl font-bold text-gray-900 dark:text-white">{t('addAsset')}</h2>
                    <p className="text-sm sm:text-base text-gray-500 dark:text-gray-400">{t('addAssetDesc') || 'Expand your portfolio by adding new assets'}</p>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4 sm:gap-6">
                    {/* Bank/Cash */}
                    <div className="bg-white dark:bg-[#161b22] border border-gray-200 dark:border-gray-800 rounded-2xl sm:rounded-3xl p-4 sm:p-6 hover:border-green-500/30 transition-all duration-300 group shadow-sm">
                      <div className="w-10 h-10 sm:w-12 sm:h-12 bg-green-100 dark:bg-green-900/20 rounded-xl sm:rounded-2xl flex items-center justify-center mb-3 sm:mb-4 group-hover:bg-green-600 group-hover:text-white transition-all text-green-600 dark:text-green-500">
                        <FiCreditCard className="w-5 h-5 sm:w-6 sm:h-6" />
                      </div>
                      <h3 className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white mb-1">{t('addCash') || 'Bank & E-Wallet'}</h3>
                      <p className="text-xs sm:text-sm text-gray-500 mb-4 sm:mb-6">{t('addCashDesc')}</p>
                      <ErrorBoundary>
                        <CashInput onAdd={(...args) => executeWithPriceCheck(addCash, 'Add Cash', ...args)} onComplete={() => setActiveTab('portfolio')} />
                      </ErrorBoundary>
                    </div>

                    {/* Stock */}
                    <div className="bg-white dark:bg-[#161b22] border border-gray-200 dark:border-gray-800 rounded-2xl sm:rounded-3xl p-4 sm:p-6 hover:border-blue-500/30 transition-all duration-300 group shadow-sm">
                      <div className="w-10 h-10 sm:w-12 sm:h-12 bg-blue-100 dark:bg-blue-900/20 rounded-xl sm:rounded-2xl flex items-center justify-center mb-3 sm:mb-4 group-hover:bg-blue-600 group-hover:text-white transition-all text-blue-600 dark:text-blue-500">
                        <svg className="w-5 h-5 sm:w-6 sm:h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6" /></svg>
                      </div>
                      <h3 className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white mb-1">{t('addStock')}</h3>
                      <p className="text-xs sm:text-sm text-gray-500 mb-4 sm:mb-6">{t('addStockDesc') || 'Indonesian & US Stocks'}</p>
                      <ErrorBoundary>
                        <StockInput onAdd={(...args) => executeWithPriceCheck(addStock, 'Add Stock', ...args)} onComplete={() => setActiveTab('portfolio')} exchangeRate={exchangeRate} />
                      </ErrorBoundary>
                    </div>

                    {/* Crypto */}
                    <div className="bg-white dark:bg-[#161b22] border border-gray-200 dark:border-gray-800 rounded-2xl sm:rounded-3xl p-4 sm:p-6 hover:border-purple-500/30 transition-all duration-300 group shadow-sm">
                      <div className="w-10 h-10 sm:w-12 sm:h-12 bg-purple-100 dark:bg-purple-900/20 rounded-xl sm:rounded-2xl flex items-center justify-center mb-3 sm:mb-4 group-hover:bg-purple-600 group-hover:text-white transition-all text-purple-600 dark:text-purple-500">
                        <svg className="w-5 h-5 sm:w-6 sm:h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                      </div>
                      <h3 className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white mb-1">{t('addCrypto')}</h3>
                      <p className="text-xs sm:text-sm text-gray-500 mb-4 sm:mb-6">{t('addCryptoDesc')}</p>
                      <ErrorBoundary>
                        <CryptoInput onAdd={(...args) => executeWithPriceCheck(addCrypto, 'Add Crypto', ...args)} onComplete={() => setActiveTab('portfolio')} exchangeRate={exchangeRate} />
                      </ErrorBoundary>
                    </div>

                    {/* Gold */}
                    <div className="bg-white dark:bg-[#161b22] border border-gray-200 dark:border-gray-800 rounded-2xl sm:rounded-3xl p-4 sm:p-6 hover:border-yellow-500/30 transition-all duration-300 group shadow-sm">
                      <div className="w-10 h-10 sm:w-12 sm:h-12 bg-yellow-100 dark:bg-yellow-900/20 rounded-xl sm:rounded-2xl flex items-center justify-center mb-3 sm:mb-4 group-hover:bg-yellow-600 group-hover:text-white transition-all text-yellow-600 dark:text-yellow-500">
                        <svg className="w-5 h-5 sm:w-6 sm:h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                      </div>
                      <h3 className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white mb-1">{t('addGold') || (language === 'en' ? 'Gold' : 'Emas')}</h3>
                      <p className="text-xs sm:text-sm text-gray-500 mb-4 sm:mb-6">{t('addGoldDesc') || (language === 'en' ? 'Gold Savings & Bullion' : 'Tabungan Emas & Batangan')}</p>
                      <ErrorBoundary>
                        <GoldInput onAdd={(...args) => executeWithPriceCheck(addGold, 'Add Gold', ...args)} onComplete={() => setActiveTab('portfolio')} />
                      </ErrorBoundary>
                    </div>
                  </div>


                </div>
              ) : activeTab === 'portfolio' ? (
                <ErrorBoundary>
                  <Portfolio
                    assets={assets}
                    isHeaderCollapsed={isHeaderCollapsed}
                    onToggleHeaderCollapse={setHeaderCollapsedWithPersistence}
                    searchQuery={searchQuery}
                    onSearchChange={setSearchQuery}
                    onUpdateStock={(...args) => executeWithPriceCheck(updateStock, 'Update Stock', ...args)}
                    onUpdateCrypto={(...args) => executeWithPriceCheck(updateCrypto, 'Update Crypto', ...args)}
                    onUpdateGold={(...args) => executeWithPriceCheck(updateGold, 'Update Gold', ...args)}
                    onUpdateCash={(...args) => executeWithPriceCheck(updateCash, 'Update Cash', ...args)}
                    onAddAsset={() => setActiveTab('add')}
                    onSellStock={(...args) => executeWithPriceCheck(handleSellStock, 'Sell Stock', ...args)}
                    onSellCrypto={(...args) => executeWithPriceCheck(handleSellCrypto, 'Sell Crypto', ...args)}
                    onSellGold={(...args) => executeWithPriceCheck(handleSellGold, 'Sell Gold', ...args)}
                    onSellCash={(...args) => executeWithPriceCheck(handleWithdrawCash, 'Withdraw Cash', ...args)}
                    onDeleteStock={(...args) => executeWithPriceCheck(deleteStock, 'Delete Stock', ...args)}
                    onDeleteCrypto={(...args) => executeWithPriceCheck(deleteCrypto, 'Delete Crypto', ...args)}
                    onDeleteGold={(...args) => executeWithPriceCheck(deleteGold, 'Delete Gold', ...args)}
                    onDeleteCash={(...args) => executeWithPriceCheck(deleteCash, 'Delete Cash', ...args)}
                    onRefreshPrices={performPriceFetch}
                    onRefreshExchangeRate={handleRefreshExchangeRate}
                    prices={prices}
                    exchangeRate={exchangeRate}
                    sellingLoading={sellingLoading}
                    pricesLoading={pricesLoading}
                    isUpdatingPortfolio={portfolioLoading}
                    hideBalance={hideBalance}
                    onOpenSettings={() => setIsSettingsOpen(true)}
                    onSnap={() => executeWithPriceCheck(() => recordDailySnapshot(true), 'Snapshot')}
                    priceCheckWrapper={wrapFeatureWithPriceCheck}
                  />
                </ErrorBoundary>
              ) : activeTab === 'history' ? (
                <ErrorBoundary>
                  <TransactionHistory
                    transactions={transactions}
                    user={user}
                    onTransactionsUpdate={() => { }}
                    exchangeRate={exchangeRate}
                    searchQuery={searchQuery}
                  />
                </ErrorBoundary>
              ) : null}
            </div>
          )}
          <SettingsModal
            isOpen={isSettingsOpen}
            onClose={() => setIsSettingsOpen(false)}
            hideBalance={hideBalance}
            onToggleHideBalance={() => setHideBalance(!hideBalance)}
            onOpenAllocation={() => setIsAllocationModalOpen(true)}
            onResetPortfolio={(...args) => executeWithPriceCheck(handleResetPortfolio, 'Reset Portfolio', ...args)}
            onBackup={handleBackup}
            onRestore={handleRestore}
            onLogoutAllSessions={logoutAllSessions}
            onOpenReports={() => router.push('/reports')}
            progress={resetProgress}
            processingStatus={resetStatus}
          />
        </main>

        {/* Footer */}
        <footer className="border-t border-gray-200 dark:border-gray-800 bg-white dark:bg-[#0d1117] mt-12 py-12 transition-colors duration-300">
          <div className="container mx-auto px-4">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-8 mb-8 text-sm">
              <div>
                <h5 className="font-bold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
                  <div className="w-8 h-8 bg-blue-100 dark:bg-blue-900/30 rounded-lg flex items-center justify-center text-blue-600 dark:text-blue-400">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z" /></svg>
                  </div>
                  {t('stockData')}
                </h5>
                <p className="text-gray-500 leading-relaxed">{t('stockDataSource')}</p>
              </div>
              <div>
                <h5 className="font-bold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
                  <div className="w-8 h-8 bg-purple-100 dark:bg-purple-900/30 rounded-lg flex items-center justify-center text-purple-600 dark:text-purple-400">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" /></svg>
                  </div>
                  {t('cryptoData')}
                </h5>
                <p className="text-gray-500 leading-relaxed">{t('cryptoDataSource')}</p>
              </div>
              <div>
                <h5 className="font-bold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
                  <div className="w-8 h-8 bg-green-100 dark:bg-green-900/30 rounded-lg flex items-center justify-center text-green-600 dark:text-green-400">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                  </div>
                  {t('exchangeRate')}
                </h5>
                <p className="text-gray-500 leading-relaxed">{t('exchangeRateSource')}</p>
              </div>
              <div>
                <h5 className="font-bold text-gray-900 dark:text-white mb-4 flex items-center gap-2">
                  <div className="w-8 h-8 bg-yellow-100 dark:bg-yellow-900/30 rounded-lg flex items-center justify-center text-yellow-600 dark:text-yellow-400">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                  </div>
                  {t('goldData')}
                </h5>
                <p className="text-gray-500 leading-relaxed">{t('goldDataSource')}</p>
              </div>
            </div>

            <div className="pt-8 border-t border-gray-200 dark:border-gray-800 flex flex-col md:flex-row justify-between items-center gap-4">
              <p className="text-gray-500 dark:text-gray-600">{t('copyright', { year: new Date().getFullYear() })}</p>
              <div className="flex items-center gap-4">
              </div>
            </div>
          </div>
        </footer>

        <Modal
          isOpen={confirmModal?.isOpen || false}
          title={confirmModal?.title || ''}
          type={confirmModal?.type || 'info'}
          onClose={() => setConfirmModal(null)}
        >
          {confirmModal?.type === 'success' ? (
            <div className="flex flex-col items-center justify-center p-4">
              <div className="w-16 h-16 bg-green-500/10 rounded-2xl flex items-center justify-center mb-4">
                <FiCheck className="w-8 h-8 text-green-500" />
              </div>
              <h3 className="text-xl font-bold text-green-500 mb-2">
                {confirmModal.title || 'Success'}
              </h3>
              <p className="text-gray-500 text-center mb-6">
                {confirmModal.message}
              </p>
              <button
                onClick={() => {
                  const cb = confirmModal?.onConfirm;
                  setConfirmModal(null);
                  if (cb) cb();
                }}
                className="w-full py-3 bg-green-600 hover:bg-green-500 text-white font-bold rounded-xl shadow-lg shadow-green-600/20 transition-all"
              >
                {confirmModal.confirmText || 'OK'}
              </button>
            </div>
          ) : (
            <div className="space-y-6">
              {confirmModal?.message && (
                <p className="text-gray-700 dark:text-gray-300 leading-relaxed">{confirmModal.message}</p>
              )}
              <div className="flex justify-end gap-3">
                {confirmModal?.onConfirm && (
                  <button
                    onClick={() => {
                      const cb = confirmModal?.onConfirm;
                      setConfirmModal(null);
                      if (cb) cb();
                    }}
                    className={`px-6 py-2.5 font-bold rounded-xl transition-all duration-200 shadow-lg ${confirmModal?.type === 'error'
                      ? 'bg-red-600 hover:bg-red-500 text-white shadow-red-900/20'
                      : 'bg-blue-600 hover:bg-blue-500 text-white shadow-blue-900/20'
                      }`}
                  >
                    {confirmModal?.confirmText || t('ok')}
                  </button>
                )}
              </div>
            </div>
          )}
        </Modal>


        {isAllocationModalOpen && (
          <AssetAllocationModal
            isOpen={isAllocationModalOpen}
            onClose={() => setIsAllocationModalOpen(false)}
            assets={assets}
            prices={prices}
            exchangeRate={exchangeRate}
            hideBalance={hideBalance}
          />
        )}

        <Notification
          notification={rateLimitNotification}
          onClose={() => setRateLimitNotification(null)}
        />
      </div>
    </ErrorBoundary>
  );
}
