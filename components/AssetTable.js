// AssetTable.js
import { useState, useMemo, useCallback, useRef } from 'react';
import { FiEdit2, FiTrash2, FiDollarSign } from 'react-icons/fi';
import Modal from './Modal';
import EditAssetModal from './EditAssetModal';
import ErrorBoundary from './ErrorBoundary';
import { formatNumber, formatQuantity, formatIDR, formatUSD, normalizeNumberInput, calculateSafeGainPercent } from '../lib/utils';
import { useLanguage } from '../lib/languageContext';
import { secureLogger } from './../lib/security';

export default function AssetTable({ assets, prices, exchangeRate, type, onUpdate, onSell = () => { }, onDelete = () => { }, loading = false, hideBalance = false, onPriceRefreshNeeded }) {
  const [sellingAsset, setSellingAsset] = useState(null);
  const [sellingIndex, setSellingIndex] = useState(null);
  const [sellAmount, setSellAmount] = useState('');
  const [confirmModal, setConfirmModal] = useState(null);

  // Modal state
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editingAsset, setEditingAsset] = useState(null);

  const [sortField, setSortField] = useState('name');
  const [sortDirection, setSortDirection] = useState('asc');

  // New state for editing amount (Cash/Bank)
  const [editingAmountIndex, setEditingAmountIndex] = useState(null);
  const [newAmount, setNewAmount] = useState('');

  // Mobile Expanded State
  const [expandedGroups, setExpandedGroups] = useState({});
  const actionLockRef = useRef(false);

  const { t, language } = useLanguage();

  const getMasked = (val) => {
    if (hideBalance) return '•••••••';
    return val;
  };

  // Memoize assets
  const memoizedAssets = useMemo(() => assets || [], [assets]);
  const memoizedPrices = useMemo(() => prices || {}, [prices]);
  const memoizedExchangeRate = useMemo(() => exchangeRate, [exchangeRate]);

  const calculateSingleAssetValue = useCallback((asset, currency, exchangeRateArg) => {
    if (!asset) {
      return {
        valueIDR: 0,
        valueUSD: 0,
        price: 0,
        error: t('unknownAssetType')
      };
    }

    // Use passed argument if available, otherwise fallback to memoized state
    // This resolves potential shadowing/closure staleness issues
    const rateToUse = exchangeRateArg !== undefined ? exchangeRateArg : memoizedExchangeRate;
    const numRate = Number(rateToUse);

    const isStock = type === 'stock';
    const isCash = type === 'cash';
    const isGold = type === 'gold';
    const market = asset.market || 'IDX';

    // Construct symbol based on market
    const symbol = isStock
      ? (market === 'US' ? (asset.ticker || '').toUpperCase() : `${(asset.ticker || '').toUpperCase()}.JK`)
      : (asset.symbol || '').toUpperCase();

    // Gold usually doesn't use the standard map unless we map it to 'gold' or ticker
    // But passed 'prices' usually has stock/crypto keys.
    // Gold prices are handled by parent passing 'currentPrice' usually, OR we might have a key.

    let priceData = isCash ? { price: 1 } : memoizedPrices[symbol];
    if (isGold) {
      // For gold, we rely on asset.currentPrice passed from Portfolio or calculated there
      // OR if we fetch it in prices object under ticker?
      // Portfolio.js passes 'prices' which is the big object.
      // Gold ticker in Yahoo is GC=F or similar, but we want IDR price.
      // In Portfolio.js we calculated `currentPrice` for gold item. 
      // AssetTable uses `memoizedPrices[symbol]` OR `asset.currentPrice`.
      // So we should be fine falling back to asset.currentPrice.
      priceData = { price: asset.currentPrice || 0 };
    }

    // Check if asset has manual price - if yes, use it instead of market price
    let currentPrice;
    if ((asset.useManualPrice || asset.isManual) && (asset.manualPrice || asset.price || asset.avgPrice)) {
      currentPrice = asset.manualPrice || asset.price || asset.avgPrice;
    } else {
      currentPrice = (priceData && priceData.price) ? priceData.price : (asset.currentPrice || 0);
    }

    // Guard: Return 0 values if no price is available at all
    if (!isCash && (!currentPrice || currentPrice <= 0)) {
      return {
        valueIDR: 0,
        valueUSD: 0,
        price: 0,
        error: t('priceNotAvailable')
      };
    }
    // Value Calculation
    const amount = isStock ? (market === 'US' ? asset.lots : asset.lots * 100) : asset.amount;

    let valueIDR = 0, valueUSD = 0;

    if (isStock) {
      if (market === 'US') {
        // US Stocks: Price is in USD
        valueUSD = currentPrice * amount;
        valueIDR = numRate && numRate > 0 ? valueUSD * numRate : 0;
      } else {
        // IDX Stocks: Price is in IDR
        valueIDR = Math.round(currentPrice * amount);
        valueUSD = numRate && numRate > 0 ? valueIDR / numRate : 0;
      }
    } else if (type === 'cash') {
      // Robust cash calculation
      valueIDR = Number(amount) || 0;
      valueUSD = numRate && numRate > 0 ? valueIDR / numRate : 0;
    } else if (type === 'gold') {
      // Gold
      valueIDR = currentPrice * amount;
      valueUSD = numRate && numRate > 0 ? valueIDR / numRate : 0;
    } else {
      // Crypto: Price is in USD
      valueUSD = currentPrice * amount;
      valueIDR = numRate && numRate > 0 ? valueUSD * numRate : 0;
    }

    return {
      valueIDR,
      valueUSD,
      price: currentPrice,
      error: null
    };
  }, [memoizedPrices, type, t, memoizedExchangeRate]);

  const calculateAssetValue = useCallback((asset, currency, exchangeRateArg) => {
    if (!asset) {
      return {
        valueIDR: 0,
        valueUSD: 0,
        price: 0,
        error: t('unknownAssetType')
      };
    }

    const rateToUse = exchangeRateArg !== undefined ? exchangeRateArg : memoizedExchangeRate;

    const isStock = type === 'stock';
    const isCash = type === 'cash';
    const isGold = type === 'gold';
    const market = asset.market || 'IDX';
    const symbol = isStock
      ? (market === 'US' ? (asset.ticker || '').toUpperCase() : `${(asset.ticker || '').toUpperCase()}.JK`)
      : (asset.symbol || '').toUpperCase();

    if (asset.isSummary && asset.groupAssets) {
      let totalValueIDR = 0;
      let totalValueUSD = 0;
      asset.groupAssets.forEach(a => {
        const val = calculateSingleAssetValue(a, a.currency, rateToUse);
        totalValueIDR += val.valueIDR;
        totalValueUSD += val.valueUSD;
      });

      let priceData = isCash ? { price: 1 } : memoizedPrices[symbol];
      if (isGold) {
        priceData = { price: asset.currentPrice || 0 };
      }
      const marketPrice = (priceData && priceData.price) ? priceData.price : (asset.currentPrice || 0);

      return {
        valueIDR: totalValueIDR,
        valueUSD: totalValueUSD,
        price: marketPrice,
        error: null
      };
    }

    return calculateSingleAssetValue(asset, currency, exchangeRateArg);
  }, [calculateSingleAssetValue, memoizedPrices, type, t, memoizedExchangeRate]);

  // Group and sort assets
  const sortedGroups = useMemo(() => {
    if (!memoizedAssets || !Array.isArray(memoizedAssets) || memoizedAssets.length === 0) {
      return [];
    }

    // 1. Group assets by ticker/symbol
    const groups = {};
    memoizedAssets.forEach(asset => {
      const key = (type === 'stock' || type === 'cash' || type === 'gold') ? asset.ticker : asset.symbol;
      if (!groups[key]) groups[key] = [];
      groups[key].push(asset);
    });

    // 2. Create group objects with summary
    const groupList = Object.keys(groups).map(key => {
      const groupAssets = groups[key];

      // Calculate summary values
      const totalAmount = groupAssets.reduce((sum, a) => sum + (type === 'stock' ? a.lots : a.amount), 0);

      // Calculate weighted average price
      let totalCost = 0;
      groupAssets.forEach(a => {
        const amount = type === 'stock' ? (a.market === 'US' ? a.lots : a.lots * 100) : a.amount;
        totalCost += (a.avgPrice * amount);
      });

      // Calculate total shares for avg price calculation
      const totalShares = groupAssets.reduce((sum, a) => sum + (type === 'stock' ? (a.market === 'US' ? a.lots : a.lots * 100) : a.amount), 0);
      const weightedAvgPrice = totalShares > 0 ? totalCost / totalShares : 0;

      // Use the first asset's price/market data for the summary
      const sampleAsset = groupAssets[0];
      const summary = {
        ...sampleAsset,
        lots: totalAmount,
        amount: totalAmount,
        avgPrice: weightedAvgPrice,
        isSummary: true,
        groupAssets: groupAssets,
        useManualPrice: false,
        isManual: false,
        broker: type === 'cash' ? 'Gabungan' : 'Gabungan',
        exchange: 'Gabungan',
        count: groupAssets.length,
        ticker: sampleAsset.ticker,
        symbol: sampleAsset.symbol
      };

      const assetValue = calculateAssetValue(summary, sampleAsset.currency, memoizedExchangeRate);

      // Calculate sorting values for the summary (normalize USD assets to IDR for consistent sorting)
      const costBasis = summary.avgPrice * totalShares;
      const rawGain = assetValue.price ? ((assetValue.price * totalShares) - costBasis) : 0;
      const isUSDNative = (type === 'stock' && sampleAsset.market === 'US') || type === 'crypto';
      const gainLoss = Math.round(isUSDNative ? (memoizedExchangeRate ? rawGain * memoizedExchangeRate : rawGain) : rawGain);

      // Calculate modas
      let modalIDR, modalUSD;

      if (type === 'gold' || type === 'cash' || (type === 'stock' && sampleAsset.market !== 'US')) {
        // IDR Based Assets
        modalIDR = totalCost;
        modalUSD = memoizedExchangeRate ? totalCost / memoizedExchangeRate : 0;
      } else {
        // USD Based Assets (Crypto, US Stocks)
        modalUSD = totalCost;
        modalIDR = memoizedExchangeRate ? totalCost * memoizedExchangeRate : 0;
      }

      return {
        key,
        assets: groupAssets,
        summary,
        name: key.toLowerCase(),
        amount: totalAmount,
        currentPrice: assetValue.price,
        idrValue: assetValue.valueIDR,
        usdValue: assetValue.valueUSD,
        avgPrice: weightedAvgPrice,
        modalIDR: modalIDR,
        modalUSD: modalUSD,
        gainLoss: gainLoss
      };
    });

    // 3. Sort groups
    groupList.sort((a, b) => {
      let aValue, bValue;

      switch (sortField) {
        case 'name':
          aValue = a.name; bValue = b.name; break;
        case 'amount':
          aValue = a.amount; bValue = b.amount; break;
        case 'currentPrice':
          aValue = a.currentPrice; bValue = b.currentPrice; break;
        case 'idrValue':
          aValue = a.idrValue; bValue = b.idrValue; break;
        case 'usdValue':
          aValue = a.usdValue; bValue = b.usdValue; break;
        case 'avgPrice':
          aValue = a.avgPrice; bValue = b.avgPrice; break;
        case 'modalIDR':
          aValue = a.modalIDR; bValue = b.modalIDR; break;
        case 'modalUSD':
          aValue = a.modalUSD; bValue = b.modalUSD; break;
        case 'gainLoss':
          aValue = a.gainLoss; bValue = b.gainLoss; break;
        default:
          return 0;
      }

      if (typeof aValue === 'string' && typeof bValue === 'string') {
        if (sortDirection === 'asc') return aValue.localeCompare(bValue);
        else return bValue.localeCompare(aValue);
      }

      if (sortDirection === 'asc') return aValue - bValue;
      else return bValue - aValue;
    });

    return groupList;
  }, [memoizedAssets, sortField, sortDirection, memoizedExchangeRate, type, calculateAssetValue]);

  const handleSellClick = (index, asset) => {
    setSellingIndex(index);
    setSellingAsset(asset);
    const currentAmount = type === 'stock' ? asset.lots : asset.amount;
    if (asset.isSummary) return;
    const isIDX = type === 'stock' && asset.market !== 'US';
    const defaultHalf = isIDX
      ? Math.floor(currentAmount / 2)
      : Number((currentAmount / 2).toFixed(8));
    setSellAmount(defaultHalf.toString());
  };

  const handleSaveSell = (index, asset) => {
    const isIDX = type === 'stock' && asset.market !== 'US';
    const normalizedAmount = normalizeNumberInput(sellAmount, { preferDecimalDot: !isIDX && type !== 'cash' });
    const amountToSell = parseFloat(normalizedAmount);
    const currentAmount = type === 'stock' ? asset.lots : asset.amount;

    let price;
    if (type === 'stock') {
      const isUS = asset.market === 'US';
      const tickerKey = isUS ? (asset.ticker || '').toUpperCase() : `${(asset.ticker || '').toUpperCase()}.JK`;
      price = memoizedPrices[tickerKey];
    } else if (type === 'cash') {
      price = { price: 1, currency: 'IDR' };
    } else {
      const lookupKey = (type === 'crypto' ? (asset.symbol || '') : (asset.ticker || '')).toUpperCase();
      price = memoizedPrices[lookupKey];
    }

    if (isNaN(amountToSell) || amountToSell <= 0) {
      handleCancelSell(); // Close Sell Modal
      setConfirmModal({ isOpen: true, title: t('warning'), message: t('invalidValue'), type: 'error' });
      return;
    }
    if (isIDX && (!Number.isInteger(amountToSell) || String(sellAmount).includes(','))) {
      handleCancelSell(); // Close Sell Modal
      setConfirmModal({ isOpen: true, title: t('warning'), message: t('invalidLotAmount'), type: 'error' });
      return;
    }
    if (amountToSell > currentAmount) {
      handleCancelSell(); // Close Sell Modal
      setConfirmModal({ isOpen: true, title: t('warning'), message: t('amountExceeds', { amount: currentAmount }), type: 'error' });
      return;
    }

    const ticker = (type === 'stock' || type === 'cash' || type === 'gold') ? asset.ticker : asset.symbol;
    let valueFormatted = '';

    if (price) {
      if (type === 'stock') {
        const isUSResult = asset.market === 'US';
        const shareCount = isUSResult ? amountToSell : amountToSell * 100;
        if (price.currency === 'IDR') {
          const valueIDR = shareCount * price.price;
          valueFormatted = formatIDR(valueIDR);
        } else {
          const valueUSD = shareCount * price.price;
          const valueIDR = memoizedExchangeRate ? valueUSD * memoizedExchangeRate : 0;
          valueFormatted = formatIDR(valueIDR);
        }
      } else if (type === 'cash') {
        valueFormatted = formatIDR(amountToSell);
      } else {
        const valueUSD = amountToSell * price.price;
        const valueIDR = memoizedExchangeRate ? valueUSD * memoizedExchangeRate : 0;
        valueFormatted = formatIDR(valueIDR);
      }
    }

    // Execute sell directly - guard against double-click submission
    if (actionLockRef.current) return;
    actionLockRef.current = true;
    try {
      const assetId = (type === 'stock' || type === 'cash' || type === 'gold') ? asset.ticker : asset.symbol;
      onSell(assetId, asset, amountToSell);
      setSellingIndex(null);
      setSellingAsset(null);
      setConfirmModal(null);
    } finally {
      actionLockRef.current = false;
    }
  };

  const handleCancelSell = () => {
    setSellingIndex(null);
    setSellingAsset(null);
  };

  const openEditModal = (asset) => {
    if (asset.isSummary) return;
    setEditingAsset(asset);
    setIsEditModalOpen(true);
  };

  const handleSaveAsset = (updatedAsset) => {
    if (onUpdate) {
      const id = (type === 'stock' || type === 'cash' || type === 'gold') ? updatedAsset.ticker : updatedAsset.symbol;

      // Show confirmation dialog FIRST, before updating
      setConfirmModal({
        isOpen: true,
        title: 'Konfirmasi Perubahan',
        message: `Apakah Anda yakin ingin memperbarui aset ini?`,
        type: 'warning',
        onConfirm: () => {
          // Only execute update AFTER user confirms
          onUpdate(id, updatedAsset, editingAsset);
          setConfirmModal(null);
          setTimeout(() => window.dispatchEvent(new Event('resize')), 100);
        },
        onCancel: () => {
          setConfirmModal(null);
        }
      });
    }
  };

  const handleEditAmount = (index, asset) => {
    if (asset.isSummary) return;
    setEditingAmountIndex(index);
    setNewAmount(asset.amount ? asset.amount.toString() : '0');
  };

  const handleSaveAmount = async (index, asset) => {
    try {
      const normalizedAmount = normalizeNumberInput(newAmount, { preferDecimalDot: type !== 'cash' });
      const amount = parseFloat(normalizedAmount);

      if (isNaN(amount) || amount < 0) {
        setConfirmModal({ isOpen: true, title: 'Error', message: 'Jumlah tidak valid', type: 'error', onConfirm: () => setConfirmModal(null) });
        return;
      }

      if (onUpdate) {
        const updatedAsset = { ...asset, amount: amount };
        const id = (type === 'stock' || type === 'cash') ? asset.ticker : asset.symbol;

        // Show confirmation dialog FIRST, before updating
        setConfirmModal({
          isOpen: true,
          title: 'Konfirmasi Perubahan',
          message: `Apakah Anda yakin ingin mengubah jumlah menjadi ${amount}?`,
          type: 'warning',
          onConfirm: () => {
            if (actionLockRef.current) return;
            actionLockRef.current = true;
            try {
              // Only execute update AFTER user confirms
              onUpdate(id, updatedAsset);
              setEditingAmountIndex(null);
              setNewAmount('');
              setConfirmModal(null);
            } finally {
              actionLockRef.current = false;
            }
          },
          onCancel: () => {
            setConfirmModal(null);
          }
        });
      }
    } catch (error) {
      secureLogger.error('Error saving amount:', error);
    }
  };

  const handleCancelEditAmount = () => {
    setEditingAmountIndex(null);
    setNewAmount('');
  };

  const handleDeleteClick = (index, asset) => {
    if (asset.isSummary) return;
    const assetName = (type === 'stock' || type === 'cash' || type === 'gold') ? asset.ticker : asset.symbol;
    setConfirmModal({
      isOpen: true,
      title: t('confirmDelete'),
      message: t('confirmDeleteAsset', { asset: assetName }),
      type: 'warning',
      onConfirm: () => {
        if (actionLockRef.current) return;
        actionLockRef.current = true;
        try {
          const assetId = (type === 'stock' || type === 'cash' || type === 'gold') ? asset.ticker : asset.symbol;
          onDelete(assetId, asset);
          setConfirmModal(null);
        } finally {
          actionLockRef.current = false;
        }
      },
      onCancel: () => setConfirmModal(null)
    });
  };

  const formatPrice = (price, currency, inIDR = false) => {
    if (!price && price !== 0) return t('notAvailable');
    if (currency === 'IDR' || inIDR) {
      return formatIDR(price);
    } else {
      return formatUSD(price, currency === 'USD' ? 2 : 8);
    }
  };

  const handleSort = (field) => {
    if (sortField === field) {
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      setSortField(field);
      setSortDirection('asc');
    }
  };

  return (
    <ErrorBoundary>
      {memoizedAssets.length === 0 && (
        <div className="text-center py-12">
          <div className="text-gray-500 dark:text-gray-400">
            <p className="text-lg font-medium mb-2">{t('noAssets') || 'Belum ada aset'}</p>
            <p className="text-sm">{t('addAssetsToGetStarted') || 'Tambahkan aset untuk memulai'}</p>
          </div>
        </div>
      )}

      {/* Desktop Table View - STRICTLY MATCHING REQUESTED IMAGE */}
      <div className="hidden lg:block bg-white dark:bg-[#161b22] rounded-lg shadow-sm overflow-hidden border border-gray-200 dark:border-gray-800">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 dark:bg-[#0d1117] border-b border-gray-200 dark:border-gray-800 text-gray-500 dark:text-gray-400 uppercase text-[11px] tracking-wider font-semibold">
                <th className="px-4 py-3 text-left cursor-pointer hover:text-gray-900 dark:hover:text-white transition-colors" onClick={() => handleSort('name')}>
                  {t('asset')?.toUpperCase() || 'ITEM'} {sortField === 'name' && <span className="text-blue-500 ml-1">{sortDirection === 'asc' ? '↑' : '↓'}</span>}
                </th>
                {type !== 'cash' && (
                  <th className="px-4 py-3 text-right cursor-pointer hover:text-gray-900 dark:hover:text-white transition-colors" onClick={() => handleSort('amount')}>
                    {t('amount')?.toUpperCase() || 'JUMLAH'} {sortField === 'amount' && <span className="text-blue-500 ml-1">{sortDirection === 'asc' ? '↑' : '↓'}</span>}
                  </th>
                )}
                {type !== 'cash' && (
                  <th className="px-4 py-3 text-right cursor-pointer hover:text-gray-900 dark:hover:text-white transition-colors" onClick={() => handleSort('currentPrice')}>
                    {t('currentPrice')?.toUpperCase() || 'HARGA MARKET'} {sortField === 'currentPrice' && <span className="text-blue-500 ml-1">{sortDirection === 'asc' ? '↑' : '↓'}</span>}
                  </th>
                )}
                <th className="px-4 py-3 text-right cursor-pointer hover:text-gray-900 dark:hover:text-white transition-colors" onClick={() => handleSort('idrValue')}>
                  {type === 'cash' ? t('balance')?.toUpperCase() : t('totalValue')?.toUpperCase() || 'NILAI ASET'} {sortField === 'idrValue' && <span className="text-blue-500 ml-1">{sortDirection === 'asc' ? '↑' : '↓'}</span>}
                </th>
                {type !== 'cash' && (
                  <>
                    <th className="px-4 py-3 text-right cursor-pointer hover:text-gray-900 dark:hover:text-white transition-colors" onClick={() => handleSort('avgPrice')}>
                      {t('avgPrice')?.toUpperCase() || 'RATA-RATA'} {sortField === 'avgPrice' && <span className="text-blue-500 ml-1">{sortDirection === 'asc' ? '↑' : '↓'}</span>}
                    </th>
                    <th className="px-4 py-3 text-right cursor-pointer hover:text-gray-900 dark:hover:text-white transition-colors" onClick={() => handleSort('modalIDR')}>
                      {t('totalCost')?.toUpperCase() || 'MODAL'} {sortField === 'modalIDR' && <span className="text-blue-500 ml-1">{sortDirection === 'asc' ? '↑' : '↓'}</span>}
                    </th>
                    <th className="px-4 py-3 text-right cursor-pointer hover:text-gray-900 dark:hover:text-white transition-colors" onClick={() => handleSort('gainLoss')}>
                      {t('gainLoss')?.toUpperCase() || 'UNTUNG/RUGI'} {sortField === 'gainLoss' && <span className="text-blue-500 ml-1">{sortDirection === 'asc' ? '↑' : '↓'}</span>}
                    </th>
                    <th className="px-4 py-3 text-center">{t('action')?.toUpperCase() || 'AKSI'}</th>
                  </>
                )}
                {type === 'cash' && <th className="px-4 py-3 text-center">{t('action')?.toUpperCase() || 'AKSI'}</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200 dark:divide-gray-800 bg-white dark:bg-[#161b22]">
              {sortedGroups.map((group, groupIndex) => {
                const renderRow = (asset, idx, isChild, isSummary, isLastChild = false, totalChildren = 1) => {
                  const val = calculateAssetValue(asset, asset.currency, exchangeRate);
                  const lookupKey = type === 'stock'
                    ? (asset.market === 'US' ? (asset.ticker || '').toUpperCase() : `${(asset.ticker || '').toUpperCase()}.JK`)
                    : (asset.symbol || '').toUpperCase();
                  let price = prices ? prices[lookupKey] : null;
                  if (!price) price = { price: val.price || asset.currentPrice, change: (asset.change !== undefined && asset.change !== null) ? asset.change : null };

                  const market = asset.market || 'IDX';
                  const amount = type === 'stock' ? (market === 'US' ? asset.lots : asset.lots * 100) : asset.amount;
                  const costBasis = asset.avgPrice * amount;
                  const currentVal = ((type === 'stock' && market === 'US') || type === 'crypto') ? val.valueUSD : val.valueIDR;
                  const gainRaw = currentVal - costBasis;

                  let gainIDR = 0, gainUSD = 0;
                  // US Stocks and Crypto are USD based
                  if ((type === 'stock' && market === 'US') || type === 'crypto') {
                    gainUSD = gainRaw;
                    gainIDR = exchangeRate ? gainRaw * exchangeRate : 0;
                  } else if (type === 'gold') {
                    // Gold IDR based
                    gainIDR = gainRaw;
                    gainUSD = exchangeRate ? gainRaw / exchangeRate : 0;
                  } else {
                    // IDX Stocks are IDR based
                    gainIDR = gainRaw;
                    gainUSD = exchangeRate ? gainRaw / exchangeRate : 0;
                  }

                  const isUSDNative = (type === 'stock' && market === 'US') || type === 'crypto';
                  const gainPerc = calculateSafeGainPercent(gainRaw, costBasis, { isUSD: isUSDNative });

                  // Calculate Modal (Cost Basis) for display
                  let modalIDR = 0, modalUSD = 0;
                  if ((type === 'stock' && market === 'US') || type === 'crypto') {
                    modalUSD = costBasis;
                    modalIDR = exchangeRate ? costBasis * exchangeRate : 0;
                  } else {
                    // IDX Stocks
                    modalIDR = costBasis;
                    modalUSD = exchangeRate ? costBasis / exchangeRate : 0;
                  }

                  // Calculate Avg Price in IDR and USD -- Added for Desktop Table
                  let avgIDR = 0, avgUSD = 0;
                  if ((type === 'stock' && market === 'US') || type === 'crypto') {
                    avgUSD = asset.avgPrice;
                    avgIDR = exchangeRate ? asset.avgPrice * exchangeRate : 0;
                  } else {
                    avgIDR = asset.avgPrice;
                    avgUSD = exchangeRate ? asset.avgPrice / exchangeRate : 0;
                  }



                  // Calculate Current Price in IDR and USD - USE LIVE PRICES FROM API
                  let currentIDR = 0, currentUSD = 0;

                  // CRITICAL FIX: Use live price from memoizedPrices (API data), NOT asset.currentPrice (stale)
                  // This is the key fix for real-time price updates
                  let livePrice = 0;

                  if (type === 'stock') {
                    const priceKey = market === 'US' ? (asset.ticker || '').toUpperCase() : `${(asset.ticker || '').toUpperCase()}.JK`;
                    livePrice = memoizedPrices[priceKey]?.price || 0;
                  } else if (type === 'crypto') {
                    livePrice = memoizedPrices[(asset.symbol || '').toUpperCase()]?.price || 0;
                  } else if (type === 'gold') {
                    // For gold, still use asset.currentPrice as it's calculated separately
                    livePrice = asset.currentPrice || 0;
                  } else if (type === 'cash') {
                    livePrice = 1; // Cash is always 1
                  }

                  // Fallback to asset price only if no live price available
                  const activePrice = livePrice || val.price || asset.currentPrice || 0;

                  if ((type === 'stock' && market === 'US') || type === 'crypto') {
                    currentUSD = activePrice;
                    currentIDR = exchangeRate ? activePrice * exchangeRate : 0;
                  } else if (type === 'gold') {
                    // Gold
                    currentIDR = activePrice;
                    currentUSD = exchangeRate ? activePrice / exchangeRate : 0;

                    // Set avg/modal too for Gold which falls here
                    avgIDR = asset.avgPrice;
                    avgUSD = exchangeRate ? asset.avgPrice / exchangeRate : 0;
                    modalIDR = costBasis;
                    modalUSD = exchangeRate ? costBasis / exchangeRate : 0;
                  } else {
                    currentIDR = activePrice;
                    currentUSD = exchangeRate ? activePrice / exchangeRate : 0;
                  }



                  const rowClass = isSummary
                    ? 'bg-blue-50/40 dark:bg-blue-950/20 font-semibold text-gray-900 dark:text-white border-t border-blue-200/50 dark:border-blue-900/40'
                    : (isChild
                      ? `bg-gray-50/70 dark:bg-[#121722] text-gray-700 dark:text-gray-300 hover:bg-gray-100/70 dark:hover:bg-[#161d2a] transition-colors ${isLastChild ? 'border-b border-gray-200/80 dark:border-gray-800' : ''}`
                      : 'hover:bg-gray-50 dark:hover:bg-gray-800 text-gray-700 dark:text-gray-300 transition-colors');
                  const isEditing = type === 'cash' && editingAmountIndex === idx;

                  return (
                    <tr key={idx} className={rowClass}>
                      {/* ITEM */}
                      <td className={`px-4 py-3.5 ${isChild ? 'pl-6 sm:pl-8' : ''}`}>
                        <div className="flex items-center gap-3">
                          {!isChild ? (
                            <div className={`w-8 h-8 rounded-md flex items-center justify-center text-xs font-bold text-white shadow-sm shrink-0 ${type === 'stock' ? 'bg-blue-600' : type === 'crypto' ? 'bg-purple-600' : type === 'gold' ? 'bg-yellow-600' : 'bg-green-600'}`}>
                              {(asset.ticker || asset.symbol || '').substring(0, 1)}
                            </div>
                          ) : (
                            <div className="w-8 flex items-center justify-center font-mono font-bold text-blue-500/80 dark:text-blue-400/80 text-sm select-none shrink-0">
                              {isLastChild ? '└─' : '├─'}
                            </div>
                          )}
                          <div className="flex flex-col min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-bold text-gray-900 dark:text-white flex items-center gap-1.5">
                                {asset.ticker || asset.symbol}
                                {type === 'stock' && asset.market === 'US' && (
                                  <span className="text-[10px] bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400 px-1.5 py-0.5 rounded font-bold border border-red-200 dark:border-red-900/50">US</span>
                                )}
                              </span>
                              {isSummary && (
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[10px] bg-blue-100 dark:bg-blue-900/80 text-blue-700 dark:text-blue-200 px-2 py-0.5 rounded-full font-semibold border border-blue-200 dark:border-blue-800">
                                    {t('total') || 'Total'} {t('combined') || 'Gabungan'}
                                  </span>
                                  <span className="text-[10px] bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-semibold px-2 py-0.5 rounded-full border border-indigo-200/80 dark:border-indigo-800/60">
                                    {totalChildren} {type === 'stock' ? 'Broker' : (type === 'crypto' ? 'Exchange' : 'Tempat')}
                                  </span>
                                </div>
                              )}
                            </div>
                            <div className="mt-0.5 flex items-center gap-1.5 flex-wrap">
                              {isSummary ? (
                                <span className="text-[11px] text-gray-500 dark:text-gray-400 font-medium">
                                  Total akumulasi ({totalChildren} {type === 'stock' ? 'broker' : (type === 'crypto' ? 'exchange' : 'tempat')})
                                </span>
                              ) : isChild ? (
                                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-gray-700 dark:text-gray-200 bg-gray-200/80 dark:bg-gray-800 px-2 py-0.5 rounded-md border border-gray-300/70 dark:border-gray-700">
                                  <span className="text-blue-500">📍</span> {asset.broker || asset.exchange || 'Manual Input'}
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 text-[11px] text-gray-500 dark:text-gray-400">
                                  <span>📍</span> {asset.broker || asset.exchange || 'Manual Input'}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* JUMLAH */}
                      {type !== 'cash' && (
                        <td className="px-4 py-4 text-right">
                          {isEditing ? (
                            <input
                              type="text"
                              value={newAmount}
                              onChange={(e) => setNewAmount(e.target.value)}
                              className="w-32 px-2 py-1 bg-white dark:bg-[#0d1117] border border-gray-300 dark:border-gray-700 rounded text-right text-gray-900 dark:text-white text-sm focus:ring-1 focus:ring-blue-500 outline-none"
                              autoFocus
                              aria-label={t('editAmount') || "Edit amount"}
                            />
                          ) : (
                            getMasked(formatQuantity(type === 'stock' ? asset.lots : asset.amount)) + (type === 'gold' ? 'g' : '')
                          )}
                        </td>
                      )}

                      {/* HARGA MARKET */}
                      {/* HARGA MARKET (Combined) */}
                      {type !== 'cash' && (
                        <td className="px-4 py-4 text-right">
                          <div className="flex items-center justify-end gap-2">
                            <span className="font-bold text-gray-900 dark:text-white">{getMasked(formatIDR(currentIDR))}</span>
                            {(asset.useManualPrice || asset.isManual) && <span className="text-[10px] text-yellow-600 dark:text-yellow-500 font-bold bg-yellow-100 dark:bg-yellow-900/20 px-1.5 py-0.5 rounded">MANUAL</span>}
                          </div>
                          <div className="text-xs text-gray-500 dark:text-gray-400" title={price.lastUpdate ? `Last update: ${price.lastUpdate}` : ''}>
                            {getMasked(formatUSD(currentUSD, currentUSD < 1 && currentUSD > 0 ? 4 : 2))}
                          </div>
                          <div className={`text-xs ${(price.change !== null && price.change !== undefined && price.change === 0) ? 'text-gray-500 dark:text-gray-400' : (price.change !== null && price.change !== undefined && price.change > 0) ? 'text-green-600 dark:text-green-500' : 'text-red-600 dark:text-red-500'}`}>
                            {(!asset.useManualPrice && !asset.isManual && price.change !== null && price.change !== undefined) && (
                              <>
                                {getMasked(`${price.change > 0 ? '+' : ''}${price.change}%`)}
                                <span className="text-[10px] opacity-70 ml-1">({price.changeTime || '24h'})</span>
                              </>
                            )}
                          </div>
                        </td>
                      )}

                      {/* NILAI (IDR & USD Combined) */}
                      <td className="px-4 py-4 text-right">
                        <div className="font-bold text-gray-900 dark:text-white">{getMasked(formatIDR(val.valueIDR))}</div>
                        <div className="text-xs text-gray-500 dark:text-gray-400">{getMasked(formatUSD(val.valueUSD))}</div>
                      </td>

                      {type !== 'cash' && (
                        <>
                          {/* RATA-RATA (Combined) */}
                          <td className="px-4 py-4 text-right">
                            <div className="font-bold text-gray-900 dark:text-white">{getMasked(formatIDR(avgIDR))}</div>
                            <div className="text-xs text-gray-500 dark:text-gray-400">{getMasked(formatUSD(avgUSD, avgUSD < 1 && avgUSD > 0 ? 4 : 2))}</div>
                          </td>

                          {/* MODAL (Combined) */}
                          <td className="px-4 py-4 text-right">
                            <div className="font-bold text-gray-900 dark:text-white">{getMasked(formatIDR(modalIDR))}</div>
                            <div className="text-xs text-gray-500 dark:text-gray-400">{getMasked(formatUSD(modalUSD, modalUSD < 1 && modalUSD > 0 ? 4 : 2))}</div>
                          </td>

                          {/* UNTUNG/RUGI */}
                          <td className="px-4 py-4 text-right">
                            {(() => {
                              const roundedGainIDR = Math.round(gainIDR);
                              const roundedGainUSD = Math.round(gainUSD * 100) / 100;
                              const roundedGainPerc = Math.round(gainPerc * 100) / 100;
                              return (
                                <>
                                  <div className={`font-bold ${roundedGainIDR > 0 ? 'text-green-600 dark:text-green-500' : roundedGainIDR < 0 ? 'text-red-600 dark:text-red-500' : 'text-gray-500 dark:text-gray-400'}`}>
                                    {getMasked((roundedGainIDR > 0 ? '+' : '') + formatIDR(gainIDR))}
                                  </div>
                                  <div className={`text-xs ${roundedGainPerc > 0 ? 'text-green-600 dark:text-green-500' : roundedGainPerc < 0 ? 'text-red-600 dark:text-red-500' : 'text-gray-500 dark:text-gray-400'}`}>
                                    {getMasked(`${roundedGainUSD > 0 ? '+' : ''}${formatUSD(gainUSD)}`)} <span className="opacity-70">({gainPerc.toFixed(2)}%)</span>
                                  </div>
                                </>
                              );
                            })()}
                          </td>

                          {/* AKSI */}
                          <td className="px-4 py-4 text-center">
                            {!isSummary && (
                              <div className="flex justify-center gap-1">
                                {onUpdate && <button type="button" onClick={() => openEditModal(asset)} className="text-gray-400 hover:text-gray-900 dark:text-gray-500 dark:hover:text-white p-2 rounded-lg" title={t('edit') || (language === 'en' ? 'Edit' : 'Ubah')} aria-label={t('edit') || (language === 'en' ? 'Edit' : 'Ubah')}><FiEdit2 size={14} /></button>}
                                {onSell && (
                                  <button
                                    type="button"
                                    onClick={() => handleSellClick(idx, asset)}
                                    className="text-gray-400 hover:text-green-600 dark:text-gray-500 dark:hover:text-green-500 p-2 rounded-lg"
                                    title={t('sell') || (language === 'en' ? 'Sell' : 'Jual')}
                                    aria-label={t('sell') || (language === 'en' ? 'Sell' : 'Jual')}
                                  >
                                    <FiDollarSign size={14} />
                                  </button>
                                )}
                                {onDelete && <button type="button" onClick={() => handleDeleteClick(idx, asset)} className="text-gray-400 hover:text-red-600 dark:text-gray-500 dark:hover:text-red-500 p-2 rounded-lg" title={t('delete') || (language === 'en' ? 'Delete' : 'Hapus')} aria-label={t('delete') || (language === 'en' ? 'Delete' : 'Hapus')}><FiTrash2 size={14} /></button>}
                              </div>
                            )}
                          </td>
                        </>
                      )}

                      {type === 'cash' && (
                        <td className="px-4 py-4 text-center">
                          <div className="flex justify-center gap-1">
                            {onUpdate && <button type="button" onClick={() => openEditModal(asset)} className="text-gray-500 hover:text-white p-2 rounded-lg" title={t('edit') || (language === 'en' ? 'Edit' : 'Ubah')} aria-label={t('edit') || (language === 'en' ? 'Edit' : 'Ubah')}><FiEdit2 size={14} /></button>}
                            {onDelete && <button type="button" onClick={() => handleDeleteClick(idx, asset)} className="text-gray-400 hover:text-red-600 dark:text-gray-500 dark:hover:text-red-500 p-2 rounded-lg" title={t('delete') || (language === 'en' ? 'Delete' : 'Hapus')} aria-label={t('delete') || (language === 'en' ? 'Delete' : 'Hapus')}><FiTrash2 size={14} /></button>}
                          </div>
                        </td>
                      )}
                    </tr>
                  )
                }

                const rows = [];

                // Insert visual separation / spacer row between distinct asset groups
                if (groupIndex > 0) {
                  rows.push(
                    <tr
                      key={`group-gap-${groupIndex}`}
                      className="!border-y-0 !border-none select-none pointer-events-none"
                      aria-hidden="true"
                    >
                      <td
                        colSpan={type === 'cash' ? 3 : 8}
                        className="p-0 !border-none bg-gray-100/75 dark:bg-[#0a0e17] h-3.5 sm:h-4 transition-colors"
                      >
                        <div className="h-full w-full flex items-center justify-center px-4">
                          <div className="w-full border-t border-dashed border-gray-300/70 dark:border-gray-800/80"></div>
                        </div>
                      </td>
                    </tr>
                  );
                }

                // If multiple assets with same ticker/symbol: show TOTAL row + detail rows
                if (group.summary && group.assets.length > 1) {
                  // Add summary row with "TOTAL Gabungan" badge
                  rows.push(renderRow(group.summary, `summary-${groupIndex}`, false, true, false, group.assets.length));
                  // Then add all detail rows immediately after with hierarchical tree connectors
                  group.assets.forEach((asset, i) => {
                    const isLastChild = i === group.assets.length - 1;
                    rows.push(renderRow(asset, `child-${groupIndex}-${i}`, true, false, isLastChild, group.assets.length));
                  });
                } else if (group.assets.length === 1 && type !== 'cash') {
                  // Single asset: just show it normally
                  rows.push(renderRow(group.assets[0], `single-${groupIndex}`, false, false));
                } else if (type === 'cash') {
                  // Cash always shows all items
                  rows.push(renderRow(group.assets[0], `cash-${groupIndex}`, false, false));
                }

                return rows;
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile Cards View */}
      <div className="block lg:hidden space-y-5">
        {(() => {
          const renderMobileCard = (asset, uniqueId, isSummary = false, isChild = false, childIndex = 0, totalChildren = 1) => {
            const assetValue = calculateAssetValue(asset, asset.currency, exchangeRate);
            const lookupKey = type === 'stock'
              ? (asset.market === 'US' ? (asset.ticker || '').toUpperCase() : `${(asset.ticker || '').toUpperCase()}.JK`)
              : (asset.symbol || '').toUpperCase();
            let price = prices ? prices[lookupKey] : null;
            if (!price) price = { price: assetValue.price || asset.currentPrice, change: (asset.change !== undefined && asset.change !== null) ? asset.change : null };
            const { valueIDR, valueUSD } = assetValue;
            const change = (price.change !== undefined && price.change !== null) ? price.change : null;
            const market = asset.market || 'IDX';
            const amount = type === 'stock' ? (market === 'US' ? asset.lots : asset.lots * 100) : asset.amount;
            const costBasis = asset.avgPrice * amount;
            const currentVal = ((type === 'stock' && market === 'US') || type === 'crypto') ? assetValue.valueUSD : assetValue.valueIDR;
            const gainRaw = currentVal - costBasis;
            const isUSDNative = (type === 'stock' && market === 'US') || type === 'crypto';
            let gainIDR = 0, gainUSD = 0;
            const gainPerc = calculateSafeGainPercent(gainRaw, costBasis, { isUSD: isUSDNative });

            if ((type === 'stock' && market === 'US') || type === 'crypto') {
              gainUSD = gainRaw;
              gainIDR = exchangeRate ? gainRaw * exchangeRate : 0;
            } else {
              gainIDR = gainRaw;
              gainUSD = exchangeRate ? gainRaw / exchangeRate : 0;
            }

            // Calculate Avg Price & Modal for Mobile -- Sync with Desktop Logic
            let avgIDR = 0, avgUSD = 0, modalIDR = 0, modalUSD = 0, currentIDR = 0, currentUSD = 0;
            let livePrice = 0;

            if (type === 'stock') {
              const priceKey = market === 'US' ? (asset.ticker || '').toUpperCase() : `${(asset.ticker || '').toUpperCase()}.JK`;
              livePrice = memoizedPrices[priceKey]?.price || 0;
            } else if (type === 'crypto') {
              livePrice = memoizedPrices[(asset.symbol || '').toUpperCase()]?.price || 0;
            } else if (type === 'gold') {
              livePrice = asset.currentPrice || 0;
            } else if (type === 'cash') {
              livePrice = 1;
            }

            const activePrice = livePrice || asset.price || asset.currentPrice || 0;

            if ((type === 'stock' && market === 'US') || type === 'crypto') {
              avgUSD = asset.avgPrice;
              avgIDR = exchangeRate ? asset.avgPrice * exchangeRate : 0;
              modalUSD = costBasis;
              modalIDR = exchangeRate ? costBasis * exchangeRate : 0;
              currentUSD = activePrice;
              currentIDR = exchangeRate ? activePrice * exchangeRate : 0;
            } else {
              avgIDR = asset.avgPrice;
              avgUSD = exchangeRate ? asset.avgPrice / exchangeRate : 0;
              modalIDR = costBasis;
              modalUSD = exchangeRate ? costBasis / exchangeRate : 0;
              currentIDR = activePrice;
              currentUSD = exchangeRate ? activePrice / exchangeRate : 0;
            }

            const isEditing = type === 'cash' && editingAmountIndex === uniqueId;

            return (
              <div
                key={uniqueId}
                className={`rounded-3xl p-5 border shadow-sm relative overflow-hidden transition-all ${
                  isSummary
                    ? 'bg-blue-50/30 dark:bg-[#121926] border-blue-200 dark:border-blue-900/60 ring-1 ring-blue-500/20'
                    : isChild
                    ? 'bg-white dark:bg-[#161b22] border-gray-200 dark:border-gray-800/80 hover:border-gray-300 dark:hover:border-gray-700'
                    : 'bg-white dark:bg-[#161b22] border-gray-200 dark:border-gray-800 hover:border-gray-300 dark:hover:border-gray-700'
                }`}
              >
                {/* Top Row: Icon + Ticker + Actions */}
                <div className="flex justify-between items-start mb-4">
                  <div className="flex items-center gap-3 min-w-0">
                    {!isChild ? (
                      <div className={`w-12 h-12 rounded-2xl flex items-center justify-center font-bold text-sm shadow-inner shrink-0 ${
                        type === 'stock' ? 'bg-blue-50 dark:bg-[#1f2937] text-blue-600 dark:text-blue-400' :
                        type === 'crypto' ? 'bg-purple-50 dark:bg-[#1f2937] text-purple-600 dark:text-purple-400' :
                        type === 'gold' ? 'bg-yellow-50 dark:bg-[#1f2937] text-yellow-600 dark:text-yellow-400' :
                        'bg-green-50 dark:bg-[#1f2937] text-emerald-600 dark:text-emerald-400'
                      }`}>
                        {(asset.ticker || asset.symbol || '').substring(0, 2)}
                      </div>
                    ) : (
                      <div className="w-9 h-9 rounded-xl flex items-center justify-center font-mono font-bold text-blue-500 dark:text-blue-400 bg-blue-50/50 dark:bg-blue-950/40 border border-blue-200/50 dark:border-blue-900/40 text-xs shrink-0 select-none">
                        {childIndex === totalChildren - 1 ? '└─' : '├─'}
                      </div>
                    )}
                    <div className="min-w-0">
                      <h3 className="font-bold text-gray-900 dark:text-white text-base flex items-center gap-2 tracking-tight flex-wrap">
                        <span>{asset.ticker || asset.symbol}</span>
                        {type === 'stock' && asset.market === 'US' && (
                          <span className="text-[10px] bg-red-100 dark:bg-red-900/30 text-red-600 dark:text-red-400 px-2 py-0.5 rounded-full font-bold border border-red-200 dark:border-red-900/50">US</span>
                        )}
                        {(asset.useManualPrice || asset.isManual) && (
                          <span className="text-[10px] bg-yellow-100 dark:bg-yellow-900/30 text-yellow-600 dark:text-yellow-500 px-2 py-0.5 rounded-full font-bold border border-yellow-200 dark:border-yellow-900/50">MANUAL</span>
                        )}
                        {isSummary && (
                          <span className="text-[10px] bg-blue-100 dark:bg-blue-900/80 text-blue-700 dark:text-blue-200 px-2 py-0.5 rounded-full font-semibold border border-blue-200 dark:border-blue-800">
                            {t('total') || 'Total'} {t('combined') || 'Gabungan'}
                          </span>
                        )}
                      </h3>
                      <div className="mt-0.5 flex items-center gap-1.5 flex-wrap">
                        {isSummary ? (
                          <span className="text-xs text-gray-500 dark:text-gray-400 font-medium">
                            {totalChildren} {type === 'stock' ? 'Broker Sekuritas' : (type === 'crypto' ? 'Crypto Exchange' : 'Tempat')}
                          </span>
                        ) : isChild ? (
                          <span className="inline-flex items-center gap-1 text-xs font-semibold text-gray-700 dark:text-gray-200 bg-gray-100 dark:bg-gray-800 px-2 py-0.5 rounded-md border border-gray-200 dark:border-gray-700">
                            <span className="text-blue-500">📍</span> {asset.broker || asset.exchange || 'Manual Input'}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400 font-mono">
                            <span>📍</span> {asset.broker || asset.exchange || 'Manual Input'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Action Buttons */}
                  <div className="flex gap-2 shrink-0">
                    {!isEditing && !isSummary && (
                      <>
                        {onUpdate && (
                          <button
                            type="button"
                            onClick={() => type === 'cash' ? handleEditAmount(uniqueId, asset) : openEditModal(asset)}
                            className="p-2.5 bg-gray-100 dark:bg-[#0d1117] hover:bg-gray-200 dark:hover:bg-gray-800 rounded-xl text-blue-600 dark:text-blue-400 border border-gray-200 dark:border-gray-800 transition-colors active:scale-95"
                            title={t('edit') || (language === 'en' ? 'Edit' : 'Ubah')}
                            aria-label={t('edit') || (language === 'en' ? 'Edit' : 'Ubah')}
                          >
                            <FiEdit2 size={16} />
                          </button>
                        )}
                        {onDelete && (
                          <button
                            type="button"
                            onClick={() => handleDeleteClick(uniqueId, asset)}
                            className="p-2.5 bg-gray-100 dark:bg-[#0d1117] hover:bg-gray-200 dark:hover:bg-gray-800 rounded-xl text-red-600 dark:text-red-500 border border-gray-200 dark:border-gray-800 transition-colors active:scale-95"
                            title={t('delete') || (language === 'en' ? 'Delete' : 'Hapus')}
                            aria-label={t('delete') || (language === 'en' ? 'Delete' : 'Hapus')}
                          >
                            <FiTrash2 size={16} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                {/* Data Grid */}
                <div className="flex flex-col gap-3 text-sm mb-4">
                  {/* Row 1: Amount & Market Price */}
                  <div className="grid grid-cols-2 gap-3">
                    {/* Amount */}
                    <div className={`p-3 bg-gray-50 dark:bg-[#0d1117] rounded-xl border border-gray-200 dark:border-gray-800/50 ${type === 'cash' ? 'col-span-2' : ''}`}>
                      <p className="text-gray-500 text-[10px] mb-1 font-semibold uppercase tracking-wider">{t('amount')?.toUpperCase() || 'JUMLAH'}</p>
                      {isEditing ? (
                        <div className="flex flex-col gap-2">
                          <input
                            type="text"
                            value={newAmount}
                            onChange={(e) => setNewAmount(e.target.value)}
                            className="w-full px-2 py-1 bg-white dark:bg-[#161b22] border border-gray-300 dark:border-gray-700 rounded text-right text-gray-900 dark:text-white text-sm focus:ring-1 focus:ring-blue-500 outline-none"
                            aria-label={t('editAmount') || 'Edit Amount'}
                          />
                          <p className="text-[10px] text-gray-500 dark:text-gray-400 font-mono mt-1 text-right">
                            Est. Total Aset: {formatIDR(parseFloat(normalizeNumberInput(newAmount)) || 0)}
                          </p>
                          <div className="flex justify-end gap-2">
                            <button type="button" onClick={() => handleSaveAmount(uniqueId, asset)} className="text-[10px] bg-green-600 px-2 py-1 rounded text-white">Save</button>
                            <button type="button" onClick={handleCancelEditAmount} className="text-[10px] bg-gray-600 px-2 py-1 rounded text-white">Cancel</button>
                          </div>
                        </div>
                      ) : (
                        <div>
                          <p className="font-bold text-gray-700 dark:text-gray-200 font-mono text-sm">{getMasked(formatQuantity(type === 'stock' ? asset.lots : asset.amount))}</p>
                          {type === 'cash' && (
                            <p className="text-gray-500 dark:text-gray-400 font-mono text-[10px] mt-0.5">
                              {getMasked(formatUSD(valueUSD))}
                            </p>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Market Price */}
                    {type !== 'cash' && (
                      <div className="text-right p-3 bg-gray-50 dark:bg-[#0d1117] rounded-xl border border-gray-200 dark:border-gray-800/50">
                        <p className="text-gray-500 text-[10px] mb-1 font-semibold uppercase tracking-wider flex justify-end items-center gap-1">
                          {t('currentPrice')?.toUpperCase() || 'HARGA MARKET'}
                          {(asset.useManualPrice || asset.isManual) && <span className="text-[9px] text-yellow-600 dark:text-yellow-500 font-bold bg-yellow-100 dark:bg-yellow-900/20 px-1.5 py-0.5 rounded">MANUAL</span>}
                        </p>
                        <div className="flex flex-col items-end">
                          <p className="font-bold text-gray-700 dark:text-gray-200 font-mono text-sm">{getMasked(formatIDR(currentIDR))}</p>
                          <p className="text-gray-500 dark:text-gray-400 font-mono text-[10px]">{getMasked(formatUSD(currentUSD, currentUSD < 1 && currentUSD > 0 ? 4 : 2))}</p>
                          <span className={`text-[10px] font-bold ${(change !== null && change !== undefined && change === 0) ? 'text-gray-500 dark:text-gray-400' : (change !== null && change !== undefined && change > 0) ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-500'}`}>
                            {(change !== null && change !== undefined) && getMasked(`${change > 0 ? '+' : ''}${change.toFixed(2)}%`, false)}
                          </span>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Row 2: Avg Price & Modal (Cost Basis) */}
                  {type !== 'cash' && (
                    <div className="grid grid-cols-2 gap-3">
                      <div className="p-3 bg-gray-50 dark:bg-[#0d1117] rounded-xl border border-gray-200 dark:border-gray-800/50">
                        <p className="text-gray-500 text-[10px] mb-1 font-semibold uppercase tracking-wider">{t('avgPrice')?.toUpperCase() || 'RATA-RATA'}</p>
                        <p className="font-bold text-gray-600 dark:text-gray-300 font-mono text-xs">
                          {getMasked(formatIDR(avgIDR))}
                        </p>
                        <p className="font-bold text-gray-500 dark:text-gray-400 font-mono text-[10px]">
                          {getMasked(formatUSD(avgUSD, avgUSD < 1 && avgUSD > 0 ? 4 : 2))}
                        </p>
                      </div>

                      <div className="text-right p-3 bg-gray-50 dark:bg-[#0d1117] rounded-xl border border-gray-200 dark:border-gray-800/50">
                        <p className="text-gray-500 text-[10px] mb-1 font-semibold uppercase tracking-wider">{t('totalCost')?.toUpperCase() || 'MODAL'}</p>
                        <p className="font-bold text-gray-600 dark:text-gray-300 font-mono text-xs">
                          {getMasked(formatIDR(modalIDR))}
                        </p>
                        <p className="font-bold text-gray-500 dark:text-gray-400 font-mono text-[10px]">
                          {getMasked(formatUSD(modalUSD))}
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                {/* Footer: Valuation & Profit */}
                {type !== 'cash' && (
                  <div className="bg-gray-100/50 dark:bg-[#0d1117] p-4 rounded-2xl border border-gray-200 dark:border-gray-800 flex flex-col gap-4">
                    <div>
                      <p className="text-gray-500 text-[10px] uppercase font-bold tracking-wider mb-1">{t('totalValue')?.toUpperCase() || 'NILAI ASET'}</p>
                      <p className="font-bold text-gray-900 dark:text-white text-lg tracking-tight font-mono">{getMasked(formatIDR(valueIDR))}</p>
                      <p className="text-gray-500 dark:text-gray-400 text-xs font-mono">{getMasked(formatUSD(valueUSD))}</p>
                    </div>

                    <div>
                      <p className="text-gray-500 text-[10px] uppercase font-bold tracking-wider mb-1">{t('profitLoss')?.toUpperCase() || 'P/L'}</p>
                      <div className="flex flex-col">
                        {(() => {
                          const roundedGainIDR = Math.round(gainIDR);
                          const roundedGainUSD = Math.round(gainUSD * 100) / 100;
                          const roundedGainPerc = Math.round(gainPerc * 100) / 100;
                          return (
                            <>
                              <p className={`font-bold text-sm font-mono ${roundedGainIDR > 0 ? 'text-emerald-600 dark:text-emerald-400' : roundedGainIDR < 0 ? 'text-rose-600 dark:text-rose-400' : 'text-gray-500 dark:text-gray-400'}`}>
                                {getMasked((roundedGainIDR > 0 ? '+' : '') + formatIDR(gainIDR))}
                              </p>
                              <div className="flex items-center gap-2 mt-0.5">
                                <p className={`font-bold text-[10px] font-mono ${roundedGainUSD > 0 ? 'text-emerald-600/80 dark:text-emerald-400/80' : roundedGainUSD < 0 ? 'text-rose-600/80 dark:text-rose-400/80' : 'text-gray-500/80 dark:text-gray-400/80'}`}>
                                  {getMasked((roundedGainUSD > 0 ? '+' : '') + formatUSD(gainUSD))}
                                </p>
                                <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${roundedGainPerc > 0 ? 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-600 dark:text-emerald-400' : roundedGainPerc < 0 ? 'bg-rose-100 dark:bg-rose-900/30 text-rose-600 dark:text-rose-400' : 'bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400'}`}>
                                  {getMasked(`${gainPerc.toFixed(2)}%`, false)}
                                </span>
                              </div>
                            </>
                          );
                        })()}
                      </div>
                    </div>
                  </div>
                )}

                {/* Sell Button - only on individual/child assets, not summary */}
                {!isSummary && onSell && (
                  <button
                    type="button"
                    onClick={() => handleSellClick(uniqueId, asset)}
                    className="w-full mt-3 py-3.5 bg-gray-100 dark:bg-[#1f2937] hover:bg-gray-200 dark:hover:bg-[#374151] text-gray-700 dark:text-gray-200 rounded-xl flex items-center justify-center gap-2 text-sm font-bold border border-gray-300 dark:border-gray-700 transition-all hover:border-gray-400 dark:hover:border-gray-600 active:scale-95 shadow-sm"
                  >
                    <FiDollarSign className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                    {type === 'cash' ? 'Tarik Saldo' : 'Jual Aset'}
                  </button>
                )}
              </div>
            );
          };

          return sortedGroups.map((group, gIdx) => {
            const isMulti = group.summary && group.assets.length > 1;

            if (isMulti) {
              return (
                <div
                  key={`mobile-group-${gIdx}`}
                  className="bg-gray-50/70 dark:bg-[#0c1017] rounded-3xl p-3 sm:p-4 border border-blue-200/50 dark:border-blue-900/30 shadow-sm space-y-3"
                >
                  {/* Group Header Badge */}
                  <div className="flex items-center justify-between px-2 pt-1 pb-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-gray-900 dark:text-white uppercase tracking-wider">
                        {group.summary.ticker || group.summary.symbol}
                      </span>
                      <span className="text-[10px] bg-blue-100 dark:bg-blue-900/80 text-blue-700 dark:text-blue-200 px-2 py-0.5 rounded-full font-semibold">
                        Total Gabungan
                      </span>
                    </div>
                    <span className="text-[10px] bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-semibold px-2 py-0.5 rounded-full border border-indigo-200/80 dark:border-indigo-800/60">
                      {group.assets.length} {type === 'stock' ? 'Broker' : (type === 'crypto' ? 'Exchange' : 'Tempat')}
                    </span>
                  </div>

                  {/* Render Summary Card */}
                  {renderMobileCard({ ...group.summary, _isSummary: true }, `mobile-${gIdx}-summary`, true, false, 0, group.assets.length)}

                  {/* Child Cards Container with Tree Indent */}
                  <div className="pl-2 sm:pl-3 border-l-2 border-blue-400/40 dark:border-blue-500/40 space-y-3 pt-1">
                    <div className="text-[11px] font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider flex items-center gap-1.5 pb-0.5 px-1">
                      <span>↳ Rincian Tempat Simpan ({group.assets.length})</span>
                    </div>
                    {group.assets.map((asset, cIdx) =>
                      renderMobileCard(asset, `mobile-${gIdx}-child-${cIdx}`, false, true, cIdx, group.assets.length)
                    )}
                  </div>
                </div>
              );
            }

            // Single Asset Group or Cash
            return group.assets.map((asset, cIdx) =>
              renderMobileCard(asset, `mobile-${gIdx}-single-${cIdx}`, false, false, cIdx, 1)
            );
          });
        })()}
      </div>

      {
        confirmModal && (
          <Modal
            isOpen={confirmModal.isOpen}
            onClose={() => setConfirmModal(null)}
            title={confirmModal.title}
            type={confirmModal.type}
          >
            {/* Modal Body */}
            <div className="mb-6"><p className="text-gray-700 dark:text-gray-200">{confirmModal.message}</p></div>
            {confirmModal.onConfirm && (
              <div className="flex justify-end gap-3 mt-6">
                <button type="button" onClick={confirmModal.onCancel || (() => setConfirmModal(null))} className="px-6 py-3 text-sm font-medium text-gray-700 dark:text-gray-300 bg-gray-100 hover:bg-gray-200 dark:bg-[#0d1117] dark:hover:bg-gray-800 rounded-xl transition-colors">{t('cancel') || 'Batal'}</button>
                <button type="button" onClick={confirmModal.onConfirm} className={`px-6 py-3 text-sm font-medium text-white rounded-xl shadow-lg transition-transform active:scale-95 ${confirmModal.type === 'error' ? 'bg-red-600 hover:bg-red-500 shadow-red-500/20' : 'bg-amber-600 hover:bg-amber-500 shadow-amber-500/20'}`}>{t('confirm') || 'Konfirmasi'}</button>
              </div>
            )}
          </Modal>
        )
      }

      <EditAssetModal
        isOpen={isEditModalOpen}
        onClose={() => { setIsEditModalOpen(false); setEditingAsset(null); }}
        asset={editingAsset}
        onSave={handleSaveAsset}
        type={type}
        exchangeRate={exchangeRate}
        onPriceRefreshNeeded={onPriceRefreshNeeded}
      />

      {
        sellingIndex !== null && sellingAsset && (
          <Modal
            isOpen={sellingIndex !== null}
            onClose={handleCancelSell}
            title={`${t('sell')} ${sellingAsset.ticker || sellingAsset.symbol}`}
            type="warning"
          >
            <div className="space-y-4">
              <div className="bg-gray-50 dark:bg-[#0d1117] p-4 rounded-xl border border-gray-200 dark:border-gray-800">
                <label htmlFor="sellAmountInput" className="text-xs text-gray-500 dark:text-gray-400 font-bold uppercase tracking-wider mb-2 block">
                  {t('amountToSell') || 'Jumlah yang dijual'} ({type === 'stock' ? 'Lot' : 'Unit'})
                </label>
                <input
                  id="sellAmountInput"
                  type="text"
                  value={sellAmount}
                  onChange={(e) => setSellAmount(e.target.value)}
                  className="w-full px-4 py-3 bg-white dark:bg-[#161b22] border border-gray-300 dark:border-gray-700 rounded-xl text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-600 focus:outline-none focus:ring-2 focus:ring-blue-600 font-mono text-lg"
                  placeholder="0.00"
                  autoFocus
                />
              </div>

              {/* Calculation Display */}
              {sellingAsset && sellAmount && (
                <div className="px-2">
                  <p className="text-xs text-gray-500 dark:text-gray-400 font-medium mb-1">{t('estimatedValue') || 'Estimasi Nilai'}:</p>
                  <p className="text-lg font-bold text-gray-900 dark:text-white font-mono">
                    {(() => {
                      const isIDX = type === 'stock' && sellingAsset.market !== 'US';
                      const amount = parseFloat(normalizeNumberInput(sellAmount, { preferDecimalDot: !isIDX && type !== 'cash' }));
                      if (isNaN(amount) || amount <= 0) return '-';

                      const priceKey = type === 'stock' || type === 'cash'
                        ? (sellingAsset.market === 'US' ? (sellingAsset.ticker || '').toUpperCase() : `${(sellingAsset.ticker || '').toUpperCase()}.JK`)
                        : (sellingAsset.symbol || '').toUpperCase();
                      const price = type === 'cash' ? 1 : (prices && prices[priceKey]?.price || sellingAsset.currentPrice || 0);
                      if (!price || price <= 0) return '-';
                      const multiplier = type === 'stock' && sellingAsset.market !== 'US' ? 100 : 1;
                      const totalValue = amount * multiplier * price;

                      if (type === 'stock' && sellingAsset.market !== 'US') return formatIDR(totalValue);
                      if (type === 'cash' || type === 'gold') return formatIDR(totalValue);
                      return formatUSD(totalValue);
                    })()}
                  </p>
                </div>
              )}

              <div className="flex justify-end gap-3 pt-2">
                <button type="button" onClick={handleCancelSell} className="px-5 py-2.5 text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white bg-gray-100 hover:bg-gray-200 dark:bg-[#0d1117] dark:hover:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-800 transition-colors font-medium">
                  {t('cancel')}
                </button>
                <button type="button" onClick={() => handleSaveSell(sellingIndex, sellingAsset)} className="px-5 py-2.5 bg-amber-600 hover:bg-amber-500 text-white rounded-xl shadow-lg shadow-amber-900/20 font-bold transition-all active:scale-95">
                  {t('confirmSell') || 'Confirm Sell'}
                </button>
              </div>
            </div>
          </Modal>
        )
      }

    </ErrorBoundary >
  );
}