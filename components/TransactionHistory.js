import { useState, useEffect, useRef } from 'react';
import { FiClock, FiArrowUp, FiArrowDown, FiDownload, FiTrash2 } from 'react-icons/fi';
import Modal from './Modal';
import { db } from '../lib/firebase';
import React from 'react';
import PropTypes from 'prop-types';
import ErrorBoundary from './ErrorBoundary';
import { useLanguage } from '../lib/languageContext';
import { formatIDR, formatUSD, formatNumber, formatNumberUSD, escapeCsvCell, formatIdxLotAmount } from '../lib/utils';
import { doc, updateDoc } from 'firebase/firestore';
import { secureLogger } from './../lib/security';

export default function TransactionHistory({
  transactions = [],
  user,
  onTransactionsUpdate,
  exchangeRate,
  assetKey, // Tambahkan prop assetKey
  searchQuery = ''
}) {
  const [filteredTransactions, setFilteredTransactions] = useState(transactions);
  const [filter, setFilter] = useState('all'); // all, buy, sell
  const [assetTypeFilter, setAssetTypeFilter] = useState('all'); // all, stock, crypto
  const [confirmModal, setConfirmModal] = useState(null);
  const isDeletingRef = useRef(false);
  const { t, language } = useLanguage();

  // Debug logging
  useEffect(() => {
    secureLogger.log('Received transactions:', transactions);
    secureLogger.log('User:', user);
    secureLogger.log('Exchange rate:', exchangeRate);
  }, [transactions, user, exchangeRate]);

  // Delete transaction function
  const deleteTransaction = async (transactionId) => {
    try {
      if (!user?.uid) {
        throw new Error('User not authenticated');
      }

      // Find the transaction to get its details
      const transaction = transactions.find(tx => tx.id === transactionId);

      if (!transaction) {
        throw new Error('Transaction not found');
      }

      // Show confirmation dialog
      setConfirmModal({
        title: t('confirmDelete'),
        message: t('confirmDeleteTransactionHistory', {
          type: transaction.type === 'buy' ? t('buy') : t('sell'),
          asset: transaction.ticker || transaction.symbol
        }),
        confirmText: t('delete'),
        cancelText: t('cancel'),
        onConfirm: async () => {
          if (isDeletingRef.current) return;
          isDeletingRef.current = true;
          try {
            // Instead of deleting the transaction, mark it as deleted from history
            // This preserves the transaction for portfolio calculation but hides it from history
            const transactionRef = doc(db, 'users', user.uid, 'transactions', transactionId);

            // Update the transaction to mark it as deleted from history
            await updateDoc(transactionRef, {
              deletedFromHistory: true,
              deletedAt: new Date().toISOString()
            });

            // Update local state immediately for better UX
            setFilteredTransactions(prev => prev.filter(tx => tx.id !== transactionId));

            // Call the callback to refresh transactions
            if (onTransactionsUpdate) {
              onTransactionsUpdate();
            }

            setConfirmModal(null);
          } catch (error) {
            secureLogger.error('Error deleting transaction:', error);
            setConfirmModal({
              title: t('error'),
              message: (
                <div className="flex items-start space-x-3 p-4 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl">
                  <div className="flex-shrink-0 mt-0.5">
                    <svg className="w-5 h-5 text-red-500" fill="currentColor" viewBox="0 0 20 20">
                      <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
                    </svg>
                  </div>
                  <p className="text-sm text-red-800 dark:text-red-200">
                    {t('failedToDeleteTransaction', { error: error.message })}
                  </p>
                </div>
              ),
              confirmText: 'OK',
              onConfirm: () => setConfirmModal(null),
              onCancel: () => setConfirmModal(null)
            });
          } finally {
            isDeletingRef.current = false;
          }
        },
        onCancel: () => setConfirmModal(null)
      });
    } catch (error) {
      secureLogger.error('Error preparing transaction deletion:', error);

      // Show error message
      setConfirmModal({
        title: t('error'),
        message: (
          <div className="flex items-start space-x-3 p-4 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-xl">
            <div className="flex-shrink-0 mt-0.5">
              <svg className="w-5 h-5 text-red-500" fill="currentColor" viewBox="0 0 20 20">
                <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z" clipRule="evenodd" />
              </svg>
            </div>
            <p className="text-sm text-red-800 dark:text-red-200">
              {t('failedToPrepareTransactionDeletion', { error: error.message })}
            </p>
          </div>
        ),
        confirmText: 'OK',
        onConfirm: () => setConfirmModal(null),
        onCancel: () => setConfirmModal(null)
      });
    }
  };



  const handleDeleteClick = (transaction) => {
    // Call the deleteTransaction function directly
    deleteTransaction(transaction.id);
  };



  useEffect(() => {
    if (!transactions || !Array.isArray(transactions)) {
      secureLogger.log('No transactions or invalid transactions array');
      setFilteredTransactions([]);
      return;
    }

    let filtered = [...transactions]; // Create a copy of transactions array

    // Filter out 'update' transactions - hide them from history
    filtered = filtered.filter(tx => tx.type !== 'update');

    // Filter out transactions that are marked as deleted from history
    filtered = filtered.filter(tx => tx.deletedFromHistory !== true);

    // Jika ada prop assetKey, filter transactions hanya untuk assetKey (ticker/symbol)
    if (assetKey) {
      filtered = filtered.filter(tx => tx.ticker === assetKey || tx.symbol === assetKey);
    }

    // Apply type filter (buy/sell/delete)
    if (filter !== 'all') {
      filtered = filtered.filter(tx => tx.type === filter);
    }

    // Apply asset type filter
    if (assetTypeFilter !== 'all') {
      filtered = filtered.filter(tx => tx.assetType === assetTypeFilter);
    }

    // Apply search query filter
    if (searchQuery && typeof searchQuery === 'string') {
      const q = searchQuery.toLowerCase().trim();
      if (q) {
        filtered = filtered.filter(tx =>
          (tx.ticker || '').toLowerCase().includes(q) ||
          (tx.symbol || '').toLowerCase().includes(q) ||
          (tx.notes || '').toLowerCase().includes(q) ||
          (tx.broker || '').toLowerCase().includes(q) ||
          (tx.exchange || '').toLowerCase().includes(q)
        );
      }
    }

    // Sort by timestamp in descending order (guarding against invalid dates)
    filtered.sort((a, b) => {
      const timeA = new Date(a.timestamp).getTime();
      const timeB = new Date(b.timestamp).getTime();
      return (Number.isFinite(timeB) ? timeB : 0) - (Number.isFinite(timeA) ? timeA : 0);
    });

    secureLogger.log('Filtered transactions:', filtered);
    setFilteredTransactions(filtered);
  }, [filter, assetTypeFilter, transactions, assetKey, searchQuery]); // Tambahkan assetKey dan searchQuery ke dependency

  // Format tanggal ke format lokal
  const formatDate = (dateString) => {
    try {
      const date = new Date(dateString);
      if (isNaN(date.getTime())) {
        secureLogger.error('Invalid date:', dateString);
        return 'Invalid Date';
      }
      return date.toLocaleString('id-ID', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    } catch (error) {
      secureLogger.error('Error formatting date:', error, 'Date string:', dateString);
      return 'Invalid Date';
    }
  };

  // Format currency with better precision
  const formatCurrency = (value, currency) => {
    if (!value || isNaN(value)) {
      return currency === 'IDR' ? formatIDR(0) : formatUSD(0);
    }

    if (currency === 'IDR') {
      // Use dot for thousands separator for IDR (Indonesian format)
      const formatted = formatIDR(value);
      return formatted;
    } else {
      // For USD, show 1 decimal place for values < 1, and 2 for values >= 1
      const decimalPlaces = value >= 1 ? 2 : 1;
      // Use dot for thousands separator for USD
      const formatted = formatUSD(value, decimalPlaces);
      return formatted;
    }
  };

  // Format number for CSV export (without currency symbol)
  const formatNumberForCSV = (value, currency) => {
    if (!value || isNaN(value)) return currency === 'USD' ? '0.00' : '0';

    // Convert to number and round to avoid floating point precision issues
    const num = typeof value === 'string' ? parseFloat(value) : value;

    if (currency === 'IDR') {
      // For IDR, format with dot as thousands separator
      return formatNumber(Math.round(num));
    } else {
      // For USD, format with comma as thousands separator and 2 decimal places
      return num.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
      });
    }
  };



  // Calculate value based on transaction data
  const calculateValue = (transaction) => {
    if (transaction.assetType === 'stock') {
      // For stocks, always calculate both IDR and USD values
      const valueIDR = transaction.valueIDR || 0;
      const valueUSD = transaction.valueUSD || (exchangeRate && exchangeRate > 0 ? valueIDR / exchangeRate : 0);

      // If we have USD value but no IDR value, calculate IDR from USD
      const finalValueIDR = valueIDR || (exchangeRate && exchangeRate > 0 ? valueUSD * exchangeRate : 0);

      return { valueIDR: finalValueIDR, valueUSD };
    } else if (transaction.assetType === 'crypto') {
      // For crypto, always calculate both IDR and USD values
      const valueUSD = transaction.valueUSD || 0;
      const valueIDR = transaction.valueIDR || (exchangeRate && exchangeRate > 0 ? valueUSD * exchangeRate : 0);

      // If we have IDR value but no USD value, calculate USD from IDR
      const finalValueUSD = valueUSD || (exchangeRate && exchangeRate > 0 ? valueIDR / exchangeRate : 0);

      return { valueIDR, valueUSD: finalValueUSD };
    } else if (transaction.assetType === 'gold') {
      // For gold, typically IDR based in this app
      const valueIDR = transaction.valueIDR || 0;
      const valueUSD = transaction.valueUSD || (exchangeRate && exchangeRate > 0 ? valueIDR / exchangeRate : 0);
      return { valueIDR, valueUSD };
    }

    if (transaction.assetType === 'cash') {
      // For cash, it typically has IDR value directly
      const valueIDR = transaction.valueIDR || transaction.amount || 0;
      const valueUSD = transaction.valueUSD || (exchangeRate && exchangeRate > 0 ? valueIDR / exchangeRate : 0);

      return { valueIDR, valueUSD };
    }

    return { valueIDR: 0, valueUSD: 0 };
  };

  // Export to CSV with better formatting
  const exportToCSV = () => {
    try {
      // Add UTF-8 BOM to prevent Excel from showing warning
      const BOM = '\uFEFF';

      // Language-aware CSV headers
      const headers = [
        t('date'),
        t('type'),
        t('asset'),
        'Symbol',
        t('amount'),
        t('price'),
        t('idrValue'),
        t('usdValue')
      ];

      let csvContent = BOM + headers.map(escapeCsvCell).join(',') + '\n';

      filteredTransactions.forEach(tx => {
        let assetTypeText = '';
        if (tx.assetType === 'stock') assetTypeText = t('stock');
        else if (tx.assetType === 'crypto') assetTypeText = t('crypto');
        else if (tx.assetType === 'gold') assetTypeText = t('gold') || 'Gold';
        else if (tx.assetType === 'cash') assetTypeText = t('bankAndWalletShort');
        else assetTypeText = tx.assetType;

        let typeText = '';
        let amountText = 0;

        switch (tx.type) {
          case 'buy':
            typeText = t('buy');
            amountText = tx.amount;
            break;
          case 'sell':
            typeText = t('sell');
            amountText = tx.amount;
            break;
          case 'delete':
            typeText = t('delete');
            amountText = tx.amount;
            break;
          default:
            typeText = tx.type;
            amountText = tx.amount;
        }

        const values = calculateValue(tx);
        const displayAmount = tx.assetType === 'cash' ? '' : ((tx.assetType === 'stock' && tx.market !== 'US') ? formatIdxLotAmount(tx.amount) : tx.amount);

        const row = [
          formatDate(tx.timestamp),
          typeText,
          assetTypeText,
          tx.ticker || tx.symbol,
          displayAmount,
          tx.assetType === 'cash' ? '' : formatNumberForCSV(tx.price, tx.currency === 'IDR' ? 'IDR' : 'USD'),
          formatNumberForCSV(values.valueIDR, 'IDR'),
          formatNumberForCSV(values.valueUSD, 'USD')
        ];
        csvContent += row.map(escapeCsvCell).join(',') + '\n';
      });

      // Create blob with proper MIME type
      const blob = new Blob([csvContent], {
        type: 'text/csv;charset=utf-8;'
      });

      // Create download link
      const link = document.createElement('a');
      const url = URL.createObjectURL(blob);

      // Language-aware safe ISO filename
      const currentDate = new Date().toISOString().split('T')[0];
      const filename = language === 'id'
        ? `transaksi_${currentDate}.csv`
        : `transactions_${currentDate}.csv`;

      // Set download attributes
      link.setAttribute('href', url);
      link.setAttribute('download', filename);

      // Append to body and trigger download
      document.body.appendChild(link);
      link.click();

      // Cleanup after download begins (1000ms avoids Safari/mobile truncation)
      setTimeout(() => {
        if (link.parentNode) link.parentNode.removeChild(link);
        URL.revokeObjectURL(url);
      }, 1000);

    } catch (error) {
      secureLogger.error('Error exporting CSV:', error);
      setConfirmModal({
        isOpen: true,
        title: t('error'),
        message: t('exportFailed', { error: error.message }),
        type: 'error',
        confirmText: t('ok'),
        onConfirm: () => setConfirmModal(null)
      });
    }
  };

  // Delete a single transaction


  // Format nilai mata uang
  const formatValue = (value, currency) => {
    if (currency === 'IDR') {
      // Use dot for thousands separator for IDR (Indonesian format)
      return formatIDR(value, 2);
    } else {
      // Use dot for thousands separator for USD
      return formatUSD(value, 2);
    }
  };

  return (
    <ErrorBoundary>
      <div className="bg-white dark:bg-[#161b22] rounded-2xl shadow-sm border border-gray-200 dark:border-gray-800 p-6 space-y-6">
        {/* Header Section - Minimalist */}
        <div className="flex flex-col space-y-4 sm:space-y-0 sm:flex-row sm:justify-between sm:items-center">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-[#1f2937] flex items-center justify-center" aria-hidden="true">
              <svg className="w-5 h-5 text-blue-600 dark:text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
              </svg>
            </div>
            <h2 className="text-xl font-bold text-gray-900 dark:text-white">{t('transactionHistory')}</h2>
          </div>
          <div className="flex justify-center sm:justify-end">
            <button
              type="button"
              onClick={exportToCSV}
              className="px-4 py-2 bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white rounded-xl flex items-center gap-2 transition-all duration-200 hover:bg-gray-200 dark:hover:bg-gray-800 border border-gray-200 dark:border-gray-800 text-sm font-bold"
              aria-label={t('exportCSV')}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 10v6m0 0l-3-3m3 3l3-3m2 8H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              {t('exportCSV')}
            </button>
          </div>
        </div>

        {/* Filter Section - Minimalist */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Transaction Type Filter */}
          <div className="space-y-3">
            <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider">{t('transactionType')}</label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setFilter('all')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${filter === 'all'
                  ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('all')}
              </button>
              <button
                type="button"
                onClick={() => setFilter('buy')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${filter === 'buy'
                  ? 'bg-green-600 text-white shadow-lg shadow-green-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('buy')}
              </button>
              <button
                type="button"
                onClick={() => setFilter('sell')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${filter === 'sell'
                  ? 'bg-red-600 text-white shadow-lg shadow-red-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('sell')}
              </button>
              <button
                type="button"
                onClick={() => setFilter('delete')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${filter === 'delete'
                  ? 'bg-gray-800 text-white shadow-lg shadow-gray-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('delete') || 'Delete'}
              </button>
            </div>
          </div>

          {/* Asset Type Filter */}
          <div className="space-y-3">
            <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider">{t('assetType')}</label>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setAssetTypeFilter('all')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${assetTypeFilter === 'all'
                  ? 'bg-blue-600 text-white shadow-lg shadow-blue-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('allAssets')}
              </button>
              <button
                type="button"
                onClick={() => setAssetTypeFilter('cash')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${assetTypeFilter === 'cash'
                  ? 'bg-emerald-600 text-white shadow-lg shadow-emerald-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('bankAndWalletShort')}
              </button>
              <button
                type="button"
                onClick={() => setAssetTypeFilter('stock')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${assetTypeFilter === 'stock'
                  ? 'bg-blue-500 text-white shadow-lg shadow-blue-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('stocks')}
              </button>
              <button
                type="button"
                onClick={() => setAssetTypeFilter('crypto')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${assetTypeFilter === 'crypto'
                  ? 'bg-purple-600 text-white shadow-lg shadow-purple-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('crypto')}
              </button>
              <button
                type="button"
                onClick={() => setAssetTypeFilter('gold')}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-all duration-200 ${assetTypeFilter === 'gold'
                  ? 'bg-yellow-600 text-white shadow-lg shadow-yellow-900/20'
                  : 'bg-gray-100 dark:bg-[#0d1117] text-gray-500 hover:text-gray-900 dark:text-gray-400 border border-gray-200 dark:border-gray-800 hover:bg-gray-200 dark:hover:bg-gray-800 dark:hover:text-white'
                  }`}
              >
                {t('gold') || 'Gold'}
              </button>
            </div>
          </div>
        </div>

        {/* Transaction Table - Minimalist */}
        <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-gray-800">
          <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800">
            <thead className="bg-gray-50 dark:bg-[#0d1117]">
              <tr>
                <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">{t('date')}</th>
                <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">{t('type')}</th>
                <th className="px-6 py-4 text-left text-xs font-bold text-gray-500 uppercase tracking-wider">{t('asset')}</th>
                <th className="px-6 py-4 text-right text-xs font-bold text-gray-500 uppercase tracking-wider">{t('amount')}</th>
                <th className="px-6 py-4 text-right text-xs font-bold text-gray-500 uppercase tracking-wider">{t('price')}</th>
                <th className="px-6 py-4 text-right text-xs font-bold text-gray-500 uppercase tracking-wider">{t('idrValue')}</th>
                <th className="hidden lg:table-cell px-6 py-4 text-right text-xs font-bold text-gray-500 uppercase tracking-wider">{t('usdValue')}</th>
                <th className="px-6 py-4 text-right text-xs font-bold text-gray-500 uppercase tracking-wider">{t('actions')}</th>
              </tr>
            </thead>
            <tbody className="bg-white dark:bg-[#161b22] divide-y divide-gray-200 dark:divide-gray-800">
              {filteredTransactions.length === 0 ? (
                <tr>
                  <td colSpan="8">
                    <div className="flex flex-col items-center justify-center py-20">
                      <div className="w-16 h-16 rounded-full bg-gray-50 dark:bg-[#1f2937] flex items-center justify-center mb-4">
                        <svg className="w-8 h-8 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                        </svg>
                      </div>
                      <h3 className="text-lg font-bold text-gray-900 dark:text-white mb-1">{t('noTransactions')}</h3>
                      <p className="text-sm text-gray-500 max-w-sm text-center">{t('noTransactionsDesc')}</p>
                    </div>
                  </td>
                </tr>
              ) : (
                filteredTransactions.map((tx, index) => {
                  const values = calculateValue(tx);
                  return (
                    <tr key={tx.id || index} className="hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors duration-200">
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400 font-mono">
                        {formatDate(tx.timestamp)}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <span className={`px-3 py-1 text-[10px] rounded-full font-bold uppercase tracking-wide ${tx.type === 'buy'
                          ? 'bg-green-100 text-green-700 border border-green-200 dark:bg-green-900/30 dark:text-green-400 dark:border-green-900/50'
                          : tx.type === 'sell'
                            ? 'bg-red-100 text-red-700 border border-red-200 dark:bg-red-900/30 dark:text-red-400 dark:border-red-900/50'
                            : tx.type === 'delete'
                              ? 'bg-gray-100 text-gray-700 border border-gray-200 dark:bg-gray-800 dark:text-gray-400 dark:border-gray-700'
                              : 'bg-blue-100 text-blue-700 border border-blue-200 dark:bg-blue-900/30 dark:text-blue-400 dark:border-blue-900/50'
                          }`}>
                          {tx.type === 'buy' ? t('buy') :
                            tx.type === 'sell' ? t('sell') :
                              tx.type === 'delete' ? t('delete') :
                                tx.type}
                        </span>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap">
                        <div className="flex flex-col">
                          <span className="text-sm font-bold text-gray-900 dark:text-white">
                            {tx.ticker || tx.symbol}
                          </span>
                          <span className="text-xs text-gray-500">
                            {tx.assetType === 'stock' ? t('stock') :
                              tx.assetType === 'crypto' ? t('crypto') :
                                tx.assetType === 'gold' ? (t('gold') || 'Gold') :
                                  tx.assetType === 'cash' ? t('bankAndWalletShort') :
                                    tx.assetType}
                          </span>
                        </div>
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-right text-gray-600 dark:text-gray-300 font-mono">
                        {tx.assetType === 'cash' ? '-' : (tx.assetType === 'stock' && tx.market !== 'US' ? formatIdxLotAmount(tx.amount) : tx.amount)}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-right text-gray-600 dark:text-gray-300 font-mono">
                        {tx.assetType === 'cash' ? '-' : formatCurrency(tx.price, tx.currency === 'IDR' ? 'IDR' : 'USD')}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-right text-gray-900 dark:text-white font-bold font-mono">
                        {formatCurrency(values.valueIDR, 'IDR')}
                      </td>
                      <td className="hidden lg:table-cell px-6 py-4 whitespace-nowrap text-sm text-right text-gray-500 dark:text-gray-300 font-mono">
                        {formatCurrency(values.valueUSD, 'USD')}
                      </td>
                      <td className="px-6 py-4 whitespace-nowrap text-sm text-right text-gray-500">
                        <button
                          type="button"
                          onClick={() => handleDeleteClick(tx)}
                          className="text-gray-500 hover:text-red-400 transition-colors p-2.5 min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-lg hover:bg-red-900/20"
                          title={t('delete')}
                          aria-label={`${t('delete')} ${tx.ticker || tx.symbol || ''}`.trim()}
                        >
                          <FiTrash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Confirmation Modal */}
        {confirmModal && (
          <Modal
            isOpen={!!confirmModal}
            onClose={confirmModal.onCancel || (() => setConfirmModal(null))}
            title={confirmModal.title}
            type={confirmModal.type || 'warning'}
          >
            <div className="text-gray-700 dark:text-gray-300 mb-6">{confirmModal.message}</div>
            <div className="flex justify-end gap-3">
              {confirmModal.onCancel && (
                <button
                  type="button"
                  onClick={confirmModal.onCancel}
                  className="px-6 py-2.5 text-sm font-medium text-gray-700 dark:text-gray-300 bg-gray-100 dark:bg-gray-800 rounded-xl hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
                >
                  {confirmModal.cancelText || t('cancel') || 'Batal'}
                </button>
              )}
              <button
                type="button"
                onClick={confirmModal.onConfirm}
                className="px-6 py-2.5 text-sm font-medium text-white bg-red-600 hover:bg-red-500 rounded-xl shadow-lg shadow-red-500/20 transition-all active:scale-95"
              >
                {confirmModal.confirmText || t('delete') || 'Hapus'}
              </button>
            </div>
          </Modal>
        )}
      </div>
    </ErrorBoundary>
  );
}

// PropTypes validation
TransactionHistory.propTypes = {
  transactions: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string.isRequired,
    type: PropTypes.oneOf(['buy', 'sell', 'delete', 'update']).isRequired,
    ticker: PropTypes.string,
    symbol: PropTypes.string,
    amount: PropTypes.number.isRequired,
    price: PropTypes.number.isRequired,
    timestamp: PropTypes.string.isRequired,
    isPending: PropTypes.bool
  })).isRequired,
  user: PropTypes.shape({
    uid: PropTypes.string.isRequired
  }).isRequired,
  onTransactionsUpdate: PropTypes.func.isRequired,
  exchangeRate: PropTypes.number,
  assetKey: PropTypes.string // Tambahkan propTypes untuk assetKey
}; 