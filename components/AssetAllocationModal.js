import React, { useMemo, useState } from 'react';
import Modal from './Modal';
import { useLanguage } from '../lib/languageContext';
import { formatIDR, formatUSD } from '../lib/utils';
import { FiPieChart, FiTrendingUp, FiTarget, FiFilter } from 'react-icons/fi';
import PortfolioDistributionChart from './PortfolioDistributionChart';

export default function AssetAllocationModal({ isOpen, onClose, assets, prices, exchangeRate, hideBalance }) {
    const { t, language } = useLanguage();
    const isEn = language === 'en';
    const [activeTab, setActiveTab] = useState('all'); // all, stock, crypto, gold, cash
    const [calculationBasis, setCalculationBasis] = useState('total'); // 'total' or 'category'

    const getMasked = (val) => {
        if (hideBalance) return '•••••••';
        return val;
    };

    const allocationData = useMemo(() => {
        if (!assets) return { items: [], totalValue: 0 };

        let allItems = [];

        // Helper to process assets
        const processAsset = (asset, type) => {
            const isStock = type === 'stock';
            const isCash = type === 'cash';
            const isGold = type === 'gold';
            const market = asset.market || 'IDX';
            const symbol = isStock ? (market === 'US' ? asset.ticker : `${asset.ticker}.JK`) : (isGold ? (asset.ticker || 'GOLD') : asset.symbol);

            // Determine price (strictly bounded finite non-negative)
            let rawPrice = 0;
            if (isCash) {
                rawPrice = 1;
            } else if (isGold) {
                rawPrice = parseFloat(asset.currentPrice) || 0;
            } else if (asset.useManualPrice || asset.isManual) {
                rawPrice = parseFloat(asset.manualPrice || asset.price || asset.avgPrice) || 0;
            } else {
                const priceData = prices?.[symbol];
                rawPrice = priceData ? parseFloat(priceData.price) : (parseFloat(asset.currentPrice) || 0);
            }
            const price = Number.isFinite(rawPrice) && rawPrice >= 0 ? rawPrice : 0;

            // Calculate Value in IDR safely (prevents NaN propagation into totalValue)
            let valueIDR = 0;
            const rawQty = isStock ? (market === 'US' ? parseFloat(asset.lots) : parseFloat(asset.lots) * 100) : parseFloat(asset.amount);
            const amount = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 0;

            const safeRate = (Number.isFinite(exchangeRate) && exchangeRate > 0) ? exchangeRate : 0;
            if (isStock && market === 'US') {
                valueIDR = price * amount * safeRate;
            } else if (type === 'crypto') {
                valueIDR = price * amount * safeRate;
            } else {
                // IDR based (IDX Stock, Cash, Gold)
                valueIDR = price * amount;
            }
            if (!Number.isFinite(valueIDR) || valueIDR < 0) {
                valueIDR = 0;
            }

            // Identify Name
            let name = asset.ticker || asset.symbol;
            if (type === 'gold') name = asset.broker || asset.brand || name;

            const tickerUpper = (asset.ticker || asset.symbol || '').toUpperCase();
            const isStablecoin = type === 'crypto' && (tickerUpper === 'USDT' || tickerUpper === 'USDC');

            return {
                name,
                type,
                ticker: asset.ticker || asset.symbol,
                valueIDR,
                amount,
                isStablecoin
            };
        };

        // Process all types
        if (assets.stocks) assets.stocks.forEach(a => allItems.push(processAsset(a, 'stock')));
        if (assets.crypto) assets.crypto.forEach(a => allItems.push(processAsset(a, 'crypto')));
        if (assets.gold) assets.gold.forEach(a => allItems.push(processAsset(a, 'gold')));
        if (assets.cash) assets.cash.forEach(a => allItems.push(processAsset(a, 'cash')));

        // Calculate Total Portfolio Value
        const totalPortfolioValue = allItems.reduce((acc, item) => acc + item.valueIDR, 0);

        // Group by Ticker using safe Map (immune to Object.prototype collisions)
        const grouped = new Map();
        allItems.forEach(item => {
            const key = `${item.type}-${item.ticker}`;
            const existing = grouped.get(key);
            if (!existing) {
                grouped.set(key, { ...item });
            } else {
                existing.valueIDR += item.valueIDR;
                existing.amount += item.amount;
            }
        });

        // Convert to array
        let consolidatedItems = Array.from(grouped.values());

        // Sort by Value Descending
        consolidatedItems.sort((a, b) => b.valueIDR - a.valueIDR);

        return {
            items: consolidatedItems,
            totalValue: totalPortfolioValue
        };
    }, [assets, prices, exchangeRate]);

    const { displayItems, currentDenominator } = useMemo(() => {
        let filtered = allocationData.items;

        if (activeTab !== 'all') {
            filtered = allocationData.items.filter(item => item.type === activeTab);
        }

        // Calculate denominator
        let denominator = allocationData.totalValue;
        if (activeTab !== 'all' && calculationBasis === 'category') {
            denominator = filtered.reduce((acc, item) => acc + item.valueIDR, 0);
        }

        // Re-calculate percentages based on the denominator
        const display = filtered.map(item => ({
            ...item,
            percentage: denominator > 0 ? (item.valueIDR / denominator) * 100 : 0
        }));

        return { displayItems: display, currentDenominator: denominator };

    }, [allocationData, activeTab, calculationBasis]);

    // For progress bar scaling
    const maxPercentage = useMemo(() => {
        if (!displayItems || displayItems.length === 0) return 0;
        return Math.max(...displayItems.map(i => i.percentage));
    }, [displayItems]);

    // Calculate current category total for display in header
    const currentCategoryTotal = useMemo(() => {
        if (activeTab === 'all') return allocationData.totalValue;
        return displayItems.reduce((acc, item) => acc + item.valueIDR, 0);
    }, [activeTab, allocationData.totalValue, displayItems]);

    if (!isOpen) return null;

    const tabLabels = {
        all: t('all') || (isEn ? 'All' : 'Semua'),
        stock: t('stocks') || (isEn ? 'Stocks' : 'Saham'),
        crypto: t('crypto') || (isEn ? 'Crypto' : 'Kripto'),
        gold: t('gold') || (isEn ? 'Gold' : 'Emas'),
        cash: t('bankAndWalletShort') || (isEn ? 'Cash' : 'Kas / Bank')
    };

    return (
        <Modal type="default" isOpen={isOpen} onClose={onClose} title={t('assetAllocation') || (isEn ? 'Asset Allocation' : 'Alokasi Aset')}>
            <div className="space-y-6 font-sans">

                {/* Total Value Header */}
                <div className="bg-blue-50 dark:bg-blue-900/20 p-4 rounded-2xl flex items-center justify-between">
                    <div>
                        <p className="text-xs text-blue-600 dark:text-blue-300 font-bold uppercase tracking-wider">
                            {activeTab === 'all'
                                ? t('totalPortfolio')
                                : t('totalCategory', { category: tabLabels[activeTab] || activeTab })}
                        </p>
                        <h2 className="text-xl font-bold text-gray-900 dark:text-white mt-1">
                            {getMasked(formatIDR(currentCategoryTotal))}
                        </h2>
                    </div>
                    <div className="w-10 h-10 bg-blue-100 dark:bg-blue-800 rounded-xl flex items-center justify-center text-blue-600 dark:text-blue-300">
                        <FiPieChart className="w-5 h-5" />
                    </div>
                </div>

                {/* Pie Chart Display */}
                <div className="mb-4">
                    <PortfolioDistributionChart
                        title={activeTab === 'all' ? (t('assetAllocation') || (isEn ? 'Asset Allocation' : 'Alokasi Aset')) : `${t('assetAllocation') || (isEn ? 'Asset Allocation' : 'Alokasi Aset')} - ${tabLabels[activeTab] || activeTab}`}
                        data={(() => {
                            if (activeTab === 'all') {
                                const stockVal = allocationData.items.filter(i => i.type === 'stock').reduce((acc, i) => acc + i.valueIDR, 0);
                                const volatileCryptoVal = allocationData.items.filter(i => i.type === 'crypto' && !i.isStablecoin).reduce((acc, i) => acc + i.valueIDR, 0);
                                const stablecoinVal = allocationData.items.filter(i => i.type === 'crypto' && i.isStablecoin).reduce((acc, i) => acc + i.valueIDR, 0);
                                const goldVal = allocationData.items.filter(i => i.type === 'gold').reduce((acc, i) => acc + i.valueIDR, 0);
                                const cashVal = allocationData.items.filter(i => i.type === 'cash').reduce((acc, i) => acc + i.valueIDR, 0);

                                return [
                                    { name: t('stocks') || (isEn ? 'Stocks' : 'Saham'), value: stockVal, color: '#3b82f6' },
                                    { name: isEn ? 'Crypto (Volatile)' : 'Kripto (Fluktuatif)', value: volatileCryptoVal, color: '#a855f7' },
                                    { name: isEn ? 'Stablecoin (USD Cash)' : 'Stablecoin (Kas Dolar)', value: stablecoinVal, color: '#14b8a6' },
                                    { name: t('gold') || (isEn ? 'Gold' : 'Emas'), value: goldVal, color: '#eab308' },
                                    { name: t('bankAndWalletShort') || (isEn ? 'Cash Bank & E-Wallet' : 'Kas Bank & E-Wallet'), value: cashVal, color: '#10b981' }
                                ].filter(item => item.value > 0);
                            } else {
                                // Specific category
                                const colors = ['#3b82f6', '#a855f7', '#eab308', '#10b981', '#f97316', '#ec4899', '#06b6d4', '#8b5cf6', '#14b8a6', '#f43f5e'];
                                return displayItems.filter(item => item.valueIDR > 0).map((item, index) => ({
                                    name: item.ticker || item.name,
                                    value: item.valueIDR,
                                    color: colors[index % colors.length]
                                }));
                            }
                        })()}
                        totalReference={currentDenominator}
                    />
                </div>

                {/* Filters */}
                <div className="flex flex-col gap-4">
                    {/* Category Tabs */}
                    <div className="flex gap-2 overflow-x-auto pb-2 no-scrollbar">
                        {['all', 'stock', 'crypto', 'gold', 'cash'].map(type => (
                            <button
                                type="button"
                                key={type}
                                onClick={() => {
                                    setActiveTab(type);
                                    // If switching to 'all', force calculation basis to 'total' as 'category' makes no sense
                                    if (type === 'all') setCalculationBasis('total');
                                }}
                                className={`
                                    px-4 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all
                                    ${activeTab === type
                                        ? 'bg-gray-900 dark:bg-white text-white dark:text-gray-900 shadow-md transform scale-105'
                                        : 'bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700'}
                                `}
                            >
                                {tabLabels[type] || type}
                            </button>
                        ))}
                    </div>

                    {/* Calculation Basis Toggle - Only show if not 'all' */}
                    {activeTab !== 'all' && (
                        <div className="flex bg-gray-100 dark:bg-gray-800 p-1 rounded-lg">
                            <button
                                type="button"
                                onClick={() => setCalculationBasis('total')}
                                className={`flex-1 py-1.5 px-3 rounded-md text-xs font-bold transition-all ${calculationBasis === 'total'
                                    ? 'bg-white dark:bg-gray-700 text-blue-600 dark:text-blue-400 shadow-sm'
                                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
                                    }`}
                            >
                                {t('percentageOfTotal')}
                            </button>
                            <button
                                type="button"
                                onClick={() => setCalculationBasis('category')}
                                className={`flex-1 py-1.5 px-3 rounded-md text-xs font-bold transition-all ${calculationBasis === 'category'
                                    ? 'bg-white dark:bg-gray-700 text-blue-600 dark:text-blue-400 shadow-sm'
                                    : 'text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200'
                                    }`}
                            >
                                {t('percentageOfCategory')}
                            </button>
                        </div>
                    )}
                </div>

                {/* Allocation List */}
                <div className="space-y-3 max-h-[60vh] overflow-y-auto pr-2 custom-scrollbar">
                    {displayItems.map((item) => (
                        <div key={`${item.type}-${item.ticker || item.name}`} className="bg-white dark:bg-[#161b22] border border-gray-100 dark:border-gray-800 rounded-xl p-3 hover:shadow-md transition-shadow">
                            <div className="flex justify-between items-start mb-2">
                                <div className="flex items-center gap-3">
                                    <div className={`
                                        w-8 h-8 rounded-lg flex items-center justify-center text-xs font-bold text-white
                                        ${item.type === 'stock' ? 'bg-blue-600' :
                                            item.type === 'crypto' ? 'bg-purple-600' :
                                                item.type === 'gold' ? 'bg-yellow-600' : 'bg-green-600'}
                                    `}>
                                        {(item.ticker || item.name).substring(0, 1)}
                                    </div>
                                    <div>
                                        <h4 className="font-bold text-gray-900 dark:text-white text-sm">{item.ticker || item.name}</h4>
                                        <div className="flex items-center gap-2">
                                            <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                                                item.isStablecoin
                                                    ? 'bg-teal-100 dark:bg-teal-950/60 text-teal-700 dark:text-teal-400'
                                                    : 'text-gray-500 bg-gray-100 dark:bg-gray-800'
                                            }`}>
                                                {item.isStablecoin ? (isEn ? 'Stablecoin (USD Cash)' : 'Stablecoin (Kas Dolar)') : item.type.toUpperCase()}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                                <div className="text-right">
                                    <p className="font-bold text-gray-900 dark:text-white text-sm">{getMasked(formatIDR(item.valueIDR))}</p>
                                    <p className="text-xs font-bold text-blue-600 dark:text-blue-400">
                                        {item.percentage.toFixed(2)}%
                                    </p>
                                </div>
                            </div>

                            {/* Progress Bar */}
                            <div className="w-full bg-gray-100 dark:bg-gray-800 h-2 rounded-full overflow-hidden">
                                <div
                                    className={`h-full rounded-full ${item.type === 'stock' ? 'bg-blue-500' : item.type === 'crypto' ? 'bg-purple-500' : item.type === 'gold' ? 'bg-yellow-500' : 'bg-green-500'}`}
                                    style={{ width: `${Math.min(100, Math.max(0, ((item.percentage || 0) / (calculationBasis === 'total' && activeTab === 'all' ? Math.max(1, allocationData.items[0]?.percentage || 0) : Math.max(0.01, maxPercentage || 0))) * 100))}%` }}
                                ></div>
                            </div>
                        </div>
                    ))}

                    {displayItems.length === 0 && (
                        <div className="text-center py-8 text-gray-500">
                            <p>{t('emptyCategory') || (isEn ? 'No assets in this category.' : 'Tidak ada aset dalam kategori ini.')}</p>
                        </div>
                    )}
                </div>

            </div>
        </Modal>
    );
}
