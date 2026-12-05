import { secureLogger } from './security.js';
// lib/utils.js

// Helper function to normalize number input intelligently (supports copy-paste IDR & USD formats)
export const MAX_FINITE_AMOUNT = 1e14; // Guard against IEEE-754 overflow and nonsensical astronomical numbers

/**
 * Strictly parse a user-supplied numeric string/number into a bounded finite number.
 * Returns null for NaN, Infinity, -Infinity, > max, or invalid non-positive values.
 */
export function parseFinitePositive(value, { preferDecimalDot = false, allowZero = false, max = MAX_FINITE_AMOUNT } = {}) {
  const normalized = normalizeNumberInput(value, { preferDecimalDot });
  if (!normalized) return null;
  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  if (allowZero ? num < 0 : num <= 0) return null;
  if (num > max) return null;
  return num;
}

export function normalizeNumberInput(value, { preferDecimalDot = false } = {}) {
  if (value === null || value === undefined) return '';
  let normalized = String(value).trim();

  // Remove currency prefixes/symbols and whitespace without stripping scientific 'e'
  normalized = normalized.replace(/rp\.?/gi, '').replace(/[\s$€£]/g, '');

  if (normalized.includes('.') && normalized.includes(',')) {
    // Both exist. Check which one is the decimal separator (the last one)
    const lastDot = normalized.lastIndexOf('.');
    const lastComma = normalized.lastIndexOf(',');
    if (lastComma > lastDot) {
      // e.g. "1.000.000,50" -> IDR format. Remove dots, change comma to dot.
      normalized = normalized.replace(/\./g, '').replace(',', '.');
    } else {
      // e.g. "1,000,000.50" -> US format. Remove commas.
      normalized = normalized.replace(/,/g, '');
    }
  } else if (normalized.includes(',')) {
    // Only commas. e.g. "1,000,000" or "1,5" or "0,00240025"
    if (normalized.split(',').length > 2) {
      normalized = normalized.replace(/,/g, ''); // multiple commas -> thousands separators
    } else {
      const parts = normalized.split(',');
      if (!preferDecimalDot && parts[1].length === 3 && parts[0] !== '0' && parts[0] !== '-0') {
        normalized = normalized.replace(',', ''); // e.g. "1,000" -> 1000
      } else {
        normalized = normalized.replace(',', '.'); // e.g. "1,5" -> 1.5
      }
    }
  } else if (normalized.includes('.')) {
    // Only dots. e.g. "1.000.000" or "1.5" or "0.005" or "1.234"
    if (normalized.split('.').length > 2) {
      normalized = normalized.replace(/\./g, ''); // multiple dots -> IDR thousands separators
    } else {
      const parts = normalized.split('.');
      if (!preferDecimalDot && parts[1].length === 3 && parts[0] !== '0' && parts[0] !== '-0') {
        normalized = normalized.replace(/\./g, ''); // e.g. "1.000" -> 1000
      }
      // Otherwise leave the dot as decimal (e.g. "1.5", "0.005", "1.234" ETH)
    }
  }

  return normalized;
}

// Safe, fast linear integer formatter (no ReDoS regex backtracking)
export function formatThousands(integerStr, separator = '.') {
  if (!integerStr) return '0';
  const str = String(integerStr);
  const isNeg = str.startsWith('-');
  const raw = isNeg ? str.slice(1) : str;
  let result = '';
  let count = 0;
  for (let i = raw.length - 1; i >= 0; i--) {
    result = raw[i] + result;
    count++;
    if (count % 3 === 0 && i > 0) {
      result = separator + result;
    }
  }
  return isNeg ? '-' + result : result;
}

// Custom number formatting function for IDR
// Format: 1.234.567,89 (Indonesian format - dots for thousands, comma for decimal)
export function formatNumber(number, decimals = 0) {
  if (number === null || number === undefined || number === '') {
    return '0';
  }

  // Convert to number if it's a string
  const num = typeof number === 'string' ? parseFloat(number) : number;
  
  if (!Number.isFinite(num)) {
      return '0';
  }

  // Split into integer and decimal parts
  const parts = num.toFixed(decimals).split('.');
  const integerPart = parts[0];
  const decimalPart = parts[1];

  // Add dots for thousands separator (Indonesian format)
  const formattedInteger = formatThousands(integerPart, '.');

  // Combine with decimal part if exists (use comma for decimal separator in Indonesian format)
  if (decimalPart && decimals > 0) {
    return `${formattedInteger},${decimalPart}`;
  }

  return formattedInteger;
}

// Format quantity for assets - handles fractional shares and crypto amounts
// This function preserves decimal places for values < 1 or with significant decimals
// Format quantity for assets - handles fractional shares and crypto amounts
// Uses Intl.NumberFormat to preserve precision up to 8 decimal places
export function formatQuantity(number, forceDecimals = null) {
  if (number === null || number === undefined || number === '') {
    return '0';
  }

  const num = typeof number === 'string' ? parseFloat(number) : number;

  if (!Number.isFinite(num) || num === 0) return '0';

  // If specific decimals requested, use toFixed then trim
  if (forceDecimals !== null) {
    const formatted = num.toFixed(forceDecimals);
    return formatted.replace('.', ','); // ID format
  }

  // Use Intl.NumberFormat for smart formatting (up to 8 decimals for crypto precision)
  // This avoids manually guessing decimal places and incorrectly rounding values like 0.029134
  return new Intl.NumberFormat('id-ID', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 8,
    useGrouping: true
  }).format(num);
}

// Format currency for IDR (Indonesian format with dots and comma)
export function formatIDR(amount, decimals = 0) {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) {
    return 'Rp.0';
  }

  const num = typeof amount === 'string' ? parseFloat(amount) : amount;
  if (!Number.isFinite(num)) return 'Rp.0';

  const isNegative = num < 0;
  const formatted = formatNumber(Math.abs(num), decimals);
  return isNegative ? `-Rp.${formatted}` : `Rp.${formatted}`;
}

// Format number for USD display (US format with comma as thousands separator and period as decimal)
export function formatNumberUSD(number, decimals = 2) {
  if (number === null || number === undefined || number === '') {
    return '0.00';
  }

  // Convert to number if it's a string
  const num = typeof number === 'string' ? parseFloat(number) : number;
  
  if (!Number.isFinite(num)) {
      return '0.00';
  }

  // Split into integer and decimal parts
  const parts = num.toFixed(decimals).split('.');
  const integerPart = parts[0];
  const decimalPart = parts[1];

  // Add commas for thousands separator (US format)
  const formattedInteger = formatThousands(integerPart, ',');

  // Combine with decimal part if exists (use period for decimal separator in US format)
  if (decimalPart && decimals > 0) {
    return `${formattedInteger}.${decimalPart}`;
  }

  return formattedInteger;
}

// Format currency for USD (US format with comma as thousands separator and period as decimal)
export function formatUSD(amount, decimals = 2) {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) {
    return '$0.00';
  }

  const num = typeof amount === 'string' ? parseFloat(amount) : amount;
  if (!Number.isFinite(num)) return '$0.00';

  const isNegative = num < 0;
  const formatted = formatNumberUSD(Math.abs(num), decimals);
  return isNegative ? `-$${formatted}` : `$${formatted}`;
}

// Helper function to validate exchange rate
export const validateExchangeRate = (exchangeRate) => {
  if (!exchangeRate || !Number.isFinite(Number(exchangeRate)) || exchangeRate < 0) {
    throw new Error('Invalid exchange rate');
  }
};

// Helper function to calculate portfolio value with proper currency conversion
export const calculatePortfolioValue = (assets, prices, exchangeRate) => {
  let totalValueIDR = 0;
  let totalValueUSD = 0;

  // Validate exchange rate for cross-currency conversion
  if (!exchangeRate || exchangeRate <= 0) {
    secureLogger.warn('Exchange rate not available for cross-currency conversion');
  }

  // Calculate stocks value (all in IDR)
  assets.stocks.forEach(stock => {
    // Determine symbol key based on market
    const symbolKey = stock.market === 'US' ? stock.ticker : `${stock.ticker}.JK`;
    const price = prices[symbolKey] || prices[stock.ticker]; // Fallback for safety

    if (price) {
      // Determine share count based on market
      // For IDX stocks: 1 lot = 100 shares
      // For US stocks: lots field contains raw shares (as per pages/index.js logic)
      let shareCount;
      if (stock.market === 'US') {
        shareCount = stock.lots;
      } else {
        shareCount = stock.lots * 100;
      }

      if (price.currency === 'IDR') {
        const stockValueIDR = price.price * shareCount;
        totalValueIDR += stockValueIDR;

        // Convert IDR to USD for total USD calculation
        if (exchangeRate && exchangeRate > 0) {
          totalValueUSD += Math.round((stockValueIDR / exchangeRate) * 100) / 100;
        }
      } else {
        // Handle US stocks in USD
        // Price is in USD
        const stockValueUSD = price.price * shareCount;
        totalValueUSD += stockValueUSD;

        // Convert USD to IDR
        if (exchangeRate && exchangeRate > 0) {
          totalValueIDR += Math.round(stockValueUSD * exchangeRate);
        }
      }
    }
  });

  // Calculate crypto value (all in USD)
  assets.crypto.forEach(crypto => {
    const price = prices[crypto.symbol];
    if (price) {
      // Crypto prices are always in USD from API
      const cryptoValueUSD = price.price * crypto.amount;
      totalValueUSD += cryptoValueUSD;

      // Convert USD to IDR using exchange rate
      if (exchangeRate && exchangeRate > 0) {
        totalValueIDR += Math.round(cryptoValueUSD * exchangeRate);
      } else {
        secureLogger.warn(`Exchange rate not available for ${crypto.symbol} conversion`);
      }
    }
  });

  return {
    totalValueIDR: Math.round(totalValueIDR),
    totalValueUSD: Math.round(totalValueUSD * 100) / 100
  };
};

// Helper function to validate transaction data
export const validateTransaction = (transaction) => {
  const requiredFields = ['type', 'assetType', 'amount'];
  const missingFields = requiredFields.filter(field => !transaction[field]);

  if (missingFields.length > 0) {
    throw new Error(`Missing required fields: ${missingFields.join(', ')}`);
  }

  if (transaction.amount <= 0) {
    throw new Error('Amount must be greater than 0');
  }

  return true;
};

// Helper function to check if price data is available
export const isPriceDataAvailable = (prices, symbol) => {
  return prices && prices[symbol] && prices[symbol].price > 0;
};

// Helper function to get real price data
export const getRealPriceData = (prices, symbol, amount, exchangeRate) => {
  const price = prices[symbol];
  if (!price) {
    throw new Error(`Price data not available for ${symbol}`);
  }

  // Crypto prices are always in USD from API
  const valueUSD = price.price * amount;

  // Convert USD to IDR using exchange rate
  let valueIDR = 0;
  if (exchangeRate && exchangeRate > 0) {
    valueIDR = valueUSD * exchangeRate;
  } else {
    secureLogger.warn(`Exchange rate not available for ${symbol} conversion`);
  }

  return {
    valueIDR,
    valueUSD,
    price: price.price
  };
};

/**
 * Hitung posisi portofolio (jumlah, avg price, gain, porto) dari daftar transaksi
 * @param {Array} transactions - Daftar transaksi (buy/sell) untuk satu aset
 * @param {number} currentPrice - Harga pasar saat ini
 * @param {number} exchangeRate - Exchange rate untuk konversi currency (optional)
 * @returns {Object} { amount, avgPrice, totalCost, gain, porto, portoIDR, portoUSD }
 */
export function calculatePositionFromTransactions(transactions, currentPrice, exchangeRate = null) {
  let totalAmount = 0;
  let totalCost = 0;
  let totalCostIDR = 0;
  let totalCostUSD = 0;
  let entryPrice = null;
  let isDeleted = false; // Track if asset has been deleted
  let lastDeleteTimestamp = null; // Track when the last delete happened

  // secureLogger.log('Calculating position from transactions:', transactions.length, 'transactions');

  // Sort transactions by timestamp to process in chronological order
  const sortedTransactions = [...transactions].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

  sortedTransactions.forEach(tx => {
    // secureLogger.log(`Transaction: ${tx.type} ${tx.assetType} ${tx.ticker || tx.symbol} amount: ${tx.amount} price: ${tx.price} (ID: ${tx.id})`);

    // If asset has been deleted and this transaction is before the delete, skip it
    if (isDeleted && lastDeleteTimestamp && new Date(tx.timestamp) <= new Date(lastDeleteTimestamp)) {
      secureLogger.log(`Skipping transaction - asset was deleted at ${lastDeleteTimestamp}`);
      return;
    }

    if (tx.type === 'buy') {
      // For buy transactions, add to total cost and amount
      const previousTotal = totalAmount;
      totalCost += tx.price * tx.amount;
      totalAmount += tx.amount;
      // secureLogger.log(`  Buy: Added ${tx.amount} to total. Previous: ${previousTotal}, New: ${totalAmount}`);

      // Track costs in both currencies
      // Track costs in both currencies based on asset market/type
      const market = tx.market || 'IDX';
      if (tx.assetType === 'stock') {
        if (market === 'US') {
          // For US stocks, native currency is USD
          // tx.valueUSD should be reliable. If not calculate from price * amount
          const txValueUSD = tx.valueUSD || (tx.price * tx.amount);
          totalCostUSD += txValueUSD;
          // Calculate IDR from USD using exchange rate at that time (if available in tx) or skip?
          // tx.valueIDR should have been calculated at transaction time.
          if (tx.valueIDR) totalCostIDR += tx.valueIDR;
        } else {
          // IDX Stocks
          // Native is IDR
          const txValueIDR = tx.valueIDR || (tx.price * tx.amount);
          totalCostIDR += txValueIDR;
          if (tx.valueUSD) totalCostUSD += tx.valueUSD;
        }
      } else {
        // Crypto (USD native) or others
        if (tx.valueIDR) totalCostIDR += tx.valueIDR;
        if (tx.valueUSD) totalCostUSD += tx.valueUSD;
      }

      // Store entry price if provided (use the latest one)
      if (tx.entry) {
        entryPrice = tx.entry;
      }

      // secureLogger.log(`After buy: totalAmount = ${totalAmount}, totalCost = ${totalCost}, entryPrice = ${entryPrice}`);
    } else if (tx.type === 'update') {
      // For update transactions, update the average price without changing amount
      if (totalAmount > 0) {
        // Recalculate total cost with new average price
        // For stocks: totalAmount is in shares, need to convert to shares for cost calculation
        const assetType = tx.assetType || 'stock';

        // Update amount if provided in transaction
        if (tx.amount && tx.amount > 0) {
          totalAmount = tx.amount;
        }

        const totalShares = assetType === 'stock' ? totalAmount : totalAmount;
        totalCost = tx.price * totalShares;
        totalCostIDR = tx.valueIDR || totalCostIDR;
        totalCostUSD = tx.valueUSD || totalCostUSD;

        // Update entry price if provided
        if (tx.entry) {
          entryPrice = tx.entry;
        }

        // secureLogger.log(`After update transaction: totalAmount = ${totalAmount}, totalCost = ${totalCost}, new avgPrice = ${tx.price}, assetType = ${assetType}`);
      } else {
        // If no previous position exists, treat update as a buy transaction
        secureLogger.log(`No previous position found, treating update as buy transaction`);
        const previousTotal = totalAmount;
        totalCost += tx.price * tx.amount;
        totalAmount += tx.amount;
        secureLogger.log(`  Update as Buy: Added ${tx.amount} to total. Previous: ${previousTotal}, New: ${totalAmount}`);

        // Track costs in both currencies
        if (tx.valueIDR) totalCostIDR += tx.valueIDR;
        if (tx.valueUSD) totalCostUSD += tx.valueUSD;

        // Store entry price if provided
        if (tx.entry) {
          entryPrice = tx.entry;
        }

        secureLogger.log(`After update as buy: totalAmount = ${totalAmount}, totalCost = ${totalCost}, entryPrice = ${entryPrice}`);
      }
    } else if (tx.type === 'sell') {
      // Untuk jual, average price tidak berubah, hanya jumlah berkurang, cost dikurangi proporsional
      if (totalAmount > 0 && totalCost > 0) {
        const avgPrice = totalCost / totalAmount;
        const costToReduce = avgPrice * tx.amount;

        // Calculate cost ratio BEFORE modifying totalCost
        const originalTotalCost = totalCost;
        const costRatio = tx.amount / totalAmount; // Proportion of holdings being sold

        totalCost -= costToReduce;
        totalAmount -= tx.amount;

        // Reduce costs proportionally based on amount ratio (not cost ratio)
        if (totalCostIDR > 0) {
          totalCostIDR -= totalCostIDR * costRatio;
        }
        if (totalCostUSD > 0) {
          totalCostUSD -= totalCostUSD * costRatio;
        }

        if (totalAmount <= 1e-9) { // Use epsilon for float comparison
          totalAmount = 0;
          totalCost = 0;
          totalCostIDR = 0;
          totalCostUSD = 0;
        }
        // secureLogger.log(`After sell: totalAmount = ${totalAmount}, totalCost = ${totalCost}`);
      }
    } else if (tx.type === 'delete') {
      // Untuk delete, hapus semua posisi (set ke 0) dan mark as deleted
      totalAmount = 0;
      totalCost = 0;
      totalCostIDR = 0;
      totalCostUSD = 0;
      entryPrice = null;
      isDeleted = true; // Mark as deleted to skip subsequent transactions
      lastDeleteTimestamp = tx.timestamp;
      // secureLogger.log(`After delete: totalAmount = ${totalAmount}, totalCost = ${totalCost}, asset marked as deleted at ${tx.timestamp}`);
    }
  });

  // Calculate average price
  // For stocks: average price should be per share, not per lot
  const firstTx = sortedTransactions.find(tx => tx.type === 'buy' || tx.type === 'update');
  const assetType = firstTx?.assetType || 'stock';

  let avgPrice = 0;
  if (totalAmount > 0) {
    if (assetType === 'stock') {
      // For stocks: totalAmount is now in shares, avgPrice should be per share
      avgPrice = totalCost / totalAmount;
    } else {
      // For crypto: totalCost is for total amount, avgPrice is per unit
      avgPrice = totalCost / totalAmount;
    }
  }

  // Calculate current portfolio value (porto) based on current price and amount
  let porto = 0;
  let portoIDR = 0;
  let portoUSD = 0;

  if (totalAmount > 0 && currentPrice > 0) {
    // Determine currency from first transaction
    const firstTx = sortedTransactions.find(tx => tx.type === 'buy' || tx.type === 'update');
    const currency = firstTx?.currency || 'IDR';
    const assetType = firstTx?.assetType || 'stock';

    // Calculate current portfolio value
    // Calculate current portfolio value
    if (assetType === 'stock') {
      const market = firstTx?.market || 'IDX';
      if (market === 'US') {
        // US Stocks: Price is in USD
        portoUSD = currentPrice * totalAmount;
        portoIDR = exchangeRate && exchangeRate > 0 ? portoUSD * exchangeRate : 0;
        porto = portoUSD; // Use USD as primary for US stocks
      } else {
        // IDX Stocks: Price is in IDR
        portoIDR = currentPrice * totalAmount;
        portoUSD = exchangeRate && exchangeRate > 0 ? portoIDR / exchangeRate : 0;
        porto = portoIDR; // Use IDR as primary for IDX stocks
      }
    } else {
      // For crypto/gold/cash
      if (assetType === 'gold' || assetType === 'cash') {
        // Gold/Cash: IDR Native
        portoIDR = currentPrice * totalAmount;
        portoUSD = exchangeRate && exchangeRate > 0 ? portoIDR / exchangeRate : 0;
        porto = portoIDR;
      } else {
        // Crypto: USD Native
        portoUSD = currentPrice * totalAmount;
        portoIDR = exchangeRate && exchangeRate > 0 ? portoUSD * exchangeRate : 0;
        porto = portoUSD;
      }
    }
  }

  // Calculate gain/loss using the correct cost basis
  let gain = 0;
  let gainIDR = 0;
  let gainUSD = 0;

  if (totalAmount > 0) {
    // Calculate gain/loss based on current market value vs cost basis
    if (assetType === 'stock') {
      // For stocks: calculate based on shares, with market awareness
      const currentValue = currentPrice * totalAmount;
      const costBasis = avgPrice * totalAmount;
      const firstTx = sortedTransactions.find(tx => tx.type === 'buy' || tx.type === 'update');
      const market = firstTx?.market || 'IDX';

      if (market === 'US') {
        // US Stocks: Price is in USD, so gain is USD native
        gainUSD = currentValue - costBasis;
        gainIDR = exchangeRate && exchangeRate > 0 ? gainUSD * exchangeRate : 0;
        gain = gainUSD; // Use USD as primary for US stocks
      } else {
        // IDX Stocks: Price is in IDR, so gain is IDR native
        gainIDR = currentValue - costBasis;
        gainUSD = exchangeRate && exchangeRate > 0 ? gainIDR / exchangeRate : 0;
        gain = gainIDR; // Use IDR as primary for IDX stocks
      }
    } else {
      // For crypto: calculate based on amount
      const currentValue = currentPrice * totalAmount;
      const costBasis = avgPrice * totalAmount;

      if (assetType === 'gold' || assetType === 'cash') {
        // Gold and Cash are IDR native
        gainIDR = currentValue - costBasis;
        gainUSD = exchangeRate && exchangeRate > 0 ? gainIDR / exchangeRate : 0;
        gain = gainIDR;
      } else {
        // Crypto is USD native
        gainUSD = currentValue - costBasis;
        gainIDR = exchangeRate && exchangeRate > 0 ? gainUSD * exchangeRate : 0;
        gain = gainUSD;
      }
    }
  } else {
    // If amount is 0, ensure everything is 0
    totalCost = 0;
    totalCostIDR = 0;
    totalCostUSD = 0;
    avgPrice = 0;
    gain = 0;
    gainIDR = 0;
    gainUSD = 0;
    porto = 0;
    portoIDR = 0;
    portoUSD = 0;
  }

  // secureLogger.log(`Final position: amount = ${totalAmount}, avgPrice = ${avgPrice}, totalCost = ${totalCost}, gain = ${gain}, porto = ${porto}, portoIDR = ${portoIDR}, portoUSD = ${portoUSD}`);

  // Calculate gain percentage based on meaningful cost basis
  const isUSDPosition = assetType === 'crypto' || (assetType === 'stock' && firstTx?.market === 'US');
  const gainPercentage = calculateSafeGainPercent(gain, avgPrice * totalAmount, { isUSD: isUSDPosition });

  return {
    amount: totalAmount,
    avgPrice,
    totalCost,
    totalCostIDR,
    totalCostUSD,
    gain,
    gainIDR,
    gainUSD,
    porto,
    portoIDR,
    portoUSD,
    gainPercentage,
    entryPrice // Include entry price in the result
  };
}

// Shared safe gain-percentage calculator with guard against near-zero dust cost basis
export function calculateSafeGainPercent(gain, costBasis, { isUSD = false } = {}) {
  const safeCost = Number(costBasis);
  const safeGain = Number(gain);
  if (!Number.isFinite(safeCost) || !Number.isFinite(safeGain) || safeCost <= 0) return 0;

  const minMeaningfulCost = isUSD ? 0.0001 : 1;
  const rawPct = (safeGain / safeCost) * 100;
  if (!Number.isFinite(rawPct)) return 0;
  if (safeCost < minMeaningfulCost && Math.abs(rawPct) > 100000) return 0;
  return rawPct;
}

// Format converted USD values without rounding sub-dollar prices (e.g. $0.004) down to "0.00"
export function formatUsdInput(usdVal) {
  const num = Number(usdVal);
  if (!Number.isFinite(num) || num <= 0) return '0';
  const fixed = num >= 1 ? num.toFixed(4) : num.toFixed(8);
  return fixed.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

// Tambahkan helper: getGainPercent(gain, totalCost)
export function getGainPercent(gain, totalCost) {
  return calculateSafeGainPercent(gain, totalCost);
}

// Helper function to format percentage consistently
export function formatPercentage(value, decimals = 2) {
  if (value === null || value === undefined || value === '') {
    return '0.00%';
  }

  const num = typeof value === 'string' ? parseFloat(value) : value;
  if (!Number.isFinite(num)) return '0.00%';
  return `${num.toFixed(decimals)}%`;
}

// Helper function to format price consistently based on currency
export function formatPriceConsistent(price, currency, decimals = 2) {
  if (currency === 'USD') {
    return formatNumberUSD(price, decimals);
  } else {
    return formatNumber(price, decimals);
  }
}

// Format IDR safely for CSV spreadsheets: avoids leading "-Rp." which Excel evaluates as formula "=-Rp..." (#NAME?)
export function formatCsvIDR(amount, decimals = 0) {
  if (amount === null || amount === undefined || amount === '') {
    return 'Rp.0';
  }
  const num = typeof amount === 'string' ? parseFloat(amount) : amount;
  if (!Number.isFinite(num)) return 'Rp.0';

  const isNegative = num < 0;
  const formatted = formatNumber(Math.abs(num), decimals);
  return isNegative ? `Rp. -${formatted}` : `Rp.${formatted}`;
}

// Neutralize CSV formula injection (=, +, -, @, tab, CR) while letting valid numeric USD/percent literals render natively
export function escapeCsvCell(value) {
  if (value === null || value === undefined) return '""';
  let s = String(value);
  const isSafeSignedLiteral = /^-[$]?[\d.,]+%?$/.test(s);
  const formulaLike = /^(?:[\u0000-\u0020\uFEFF]*[=+\-@]|[\t\r\n])/u.test(s);
  if (!isSafeSignedLiteral && formulaLike) {
    s = "'" + s;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

// Tambahkan helper untuk ekspor portofolio ke CSV
export function exportPortfolioToCSV(assets, language = 'id') {
  // Language-aware headers
  const headers = language === 'id'
    ? ['Aset', 'Tipe', 'Qty', 'Avg Price', 'Porto', 'Gain']
    : ['Asset', 'Type', 'Qty', 'Avg Price', 'Portfolio', 'Gain'];

  let csv = headers.map(escapeCsvCell).join(';') + '\n';
  [...(assets?.stocks || []), ...(assets?.crypto || [])].forEach(a => {
    // Format numbers for CSV export with proper formatting
    let avgPrice, porto, gain;

    if (a.currency === 'USD' || a.type === 'crypto') {
      avgPrice = formatUSD(a.avgPrice || 0, 2);
      porto = formatUSD(a.porto || 0, 2);
      gain = formatUSD(a.gain || 0, 2);
    } else {
      avgPrice = formatCsvIDR(Math.round(a.avgPrice || 0));
      porto = formatCsvIDR(Math.round(a.porto || 0));
      gain = formatCsvIDR(Math.round(a.gain || 0));
    }

    const row = [
      a.ticker || a.symbol,
      a.type,
      a.type === 'stock' ? (a.lots || 0) : (a.amount || 0),
      avgPrice,
      porto,
      gain
    ];
    csv += row.map(escapeCsvCell).join(';') + '\n';
  });
  return csv;
}

/**
 * Check if demo account credentials are configured
 * @returns {boolean} True if demo account is available
 */
export const isDemoAccountAvailable = () => {
  const hasEmail = !!process.env.NEXT_PUBLIC_DEMO_EMAIL;
  const hasPassword = !!process.env.NEXT_PUBLIC_DEMO_PASSWORD;

  secureLogger.log('Demo account availability check:', {
    hasEmail,
    hasPassword,
    emailValue: process.env.NEXT_PUBLIC_DEMO_EMAIL ? 'Set' : 'Not set',
    passwordValue: process.env.NEXT_PUBLIC_DEMO_PASSWORD ? 'Set' : 'Not set'
  });

  return !!(hasEmail && hasPassword);
};

// Validate IDX stock lots (must be whole numbers)
export const validateIDXLots = (lots) => {
  const lotsNum = typeof lots === 'string' ? parseFloat(lots) : lots;
  if (!Number.isFinite(lotsNum) || lotsNum <= 0) {
    throw new Error('Lot amount must be greater than 0');
  }

  if (!Number.isInteger(lotsNum)) {
    throw new Error('IDX stock lots must be whole numbers (no decimals). 1 lot = 100 shares.');
  }

  return lotsNum;
};

// Clean up fractional lots to whole lots (for data migration)
export const cleanFractionalLots = (lots) => {
  const lotsNum = typeof lots === 'string' ? parseFloat(lots) : lots;
  if (!Number.isFinite(lotsNum) || lotsNum <= 0) {
    return 0;
  }

  // Round down to nearest whole lot
  return Math.floor(lotsNum);
};

/**
 * Get the current price for a gold asset based on its ticker, subtype, and brand.
 * This centralized function ensures consistent gold price lookup across the app.
 * 
 * @param {Object} goldPrices - The gold prices object from API: { digital: {...}, physical: {...} }
 * @param {Object} options - Options for price lookup
 * @param {string} options.ticker - Gold ticker (e.g., 'GOLD-DIGITAL', 'GOLD-ANTAM', 'GOLD-UBS', 'GOLD-GALERI24')
 * @param {string} options.subtype - Gold subtype: 'digital' or 'physical' (optional if ticker provided)
 * @param {string} options.brand - Brand for physical gold: 'antam', 'ubs', 'galeri24' (optional if ticker provided)
 * @returns {Object} { price: number, isPhysical: boolean, brand: string, source: string }
 */
export function getGoldPrice(goldPrices, options = {}) {
  const { ticker = '', subtype: inputSubtype, brand: inputBrand } = options;

  if (!goldPrices) {
    return { price: 0, isPhysical: false, brand: '', source: 'none' };
  }

  // Extract brand from ticker if not provided (e.g., GOLD-ANTAM -> antam)
  let brand = (inputBrand || '').toLowerCase();
  if (ticker && ticker.includes('-')) {
    const extractedBrand = ticker.split('-')[1]?.toLowerCase();
    if (['antam', 'ubs', 'galeri24'].includes(extractedBrand)) {
      brand = extractedBrand;
    }
  }

  // Auto-detect subtype from ticker
  let subtype = inputSubtype || 'digital';
  if (ticker) {
    const tickerUpper = ticker.toUpperCase();
    if (tickerUpper === 'GOLD-DIGITAL') {
      subtype = 'digital';
    } else if (ticker.includes('-') && ['ANTAM', 'UBS', 'GALERI24'].includes(tickerUpper.split('-')[1])) {
      subtype = 'physical';
    }
  }

  // Get price based on subtype
  if (subtype === 'digital') {
    const price = goldPrices.digital?.sellPrice || goldPrices.digital?.price || 0;
    return {
      price,
      isPhysical: false,
      brand: 'pegadaian',
      source: goldPrices.digital?.sellPrice ? 'digital-sellPrice' : 'digital-price'
    };
  } else {
    // Physical gold
    if (goldPrices.physical && goldPrices.physical[brand]) {
      return {
        price: goldPrices.physical[brand].price || 0,
        isPhysical: true,
        brand,
        source: `physical-${brand}`
      };
    } else if (goldPrices.digital?.sellPrice) {
      // Fallback to digital sellPrice if physical brand not found
      secureLogger.warn(`getGoldPrice: Physical brand '${brand}' not found, using digital sellPrice fallback`);
      return {
        price: goldPrices.digital.sellPrice,
        isPhysical: true,
        brand,
        source: 'digital-sellPrice-fallback'
      };
    }
  }

  return { price: 0, isPhysical: subtype === 'physical', brand, source: 'none' };
}

/**
 * Get available physical gold brands
 */
export const GOLD_BRANDS = ['antam', 'ubs', 'galeri24'];

/**
 * Check if a ticker is a valid gold ticker
 */
export function isGoldTicker(ticker) {
  if (!ticker) return false;
  const tickerUpper = ticker.toUpperCase();
  return tickerUpper === 'GOLD-DIGITAL' ||
    tickerUpper === 'GOLD-ANTAM' ||
    tickerUpper === 'GOLD-UBS' ||
    tickerUpper === 'GOLD-GALERI24';
}

/**
 * Parse gold ticker to extract info
 */
export function parseGoldTicker(ticker) {
  if (!ticker || !ticker.toUpperCase().startsWith('GOLD-')) {
    return { isValid: false, type: null, brand: null };
  }

  const tickerUpper = ticker.toUpperCase();
  const brand = tickerUpper.split('-')[1]?.toLowerCase();

  if (tickerUpper === 'GOLD-DIGITAL') {
    return { isValid: true, type: 'digital', brand: 'pegadaian' };
  } else if (['antam', 'ubs', 'galeri24'].includes(brand)) {
    return { isValid: true, type: 'physical', brand };
  }

  return { isValid: false, type: null, brand: null };
}

/**
 * Format IDX lot count from stored share count while preserving fractional half-sells (e.g. 50 shares -> 0.5 lots).
 */
export function formatIdxLotAmount(shares) {
  const num = typeof shares === 'number' ? shares : parseFloat(shares);
  if (!Number.isFinite(num) || num === 0) return 0;
  return Number((num / 100).toFixed(4));
}

/**
 * Safely read/write localStorage without crashing in private browsing or full-quota contexts.
 */
export function safeGetStorage(key, fallback = null) {
  if (typeof window === 'undefined') return fallback;
  try {
    const val = window.localStorage.getItem(key);
    return val !== null ? val : fallback;
  } catch {
    return fallback;
  }
}

export function safeSetStorage(key, value) {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}

const FORBIDDEN_BACKUP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TX_TYPES = new Set(['buy', 'sell', 'delete', 'update']);
const ALLOWED_ASSET_TYPES = new Set(['stock', 'crypto', 'gold', 'cash']);

/**
 * Validate Firestore document IDs so untrusted imports cannot inject slashes or traversal segments.
 */
export function isSafeFirestoreDocId(docId) {
  return typeof docId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(docId);
}

/**
 * Sanitize and validate a single restored backup transaction object.
 * Drops prototype-pollution keys, enforces finite numeric bounds, validates timestamps,
 * and binds ownership strictly to the authenticated user's uid.
 */
export function sanitizeRestoredTransaction(rawTx, authenticatedUid = null) {
  if (!rawTx || typeof rawTx !== 'object' || Array.isArray(rawTx)) return null;

  const clean = {};
  for (const [key, val] of Object.entries(rawTx)) {
    if (!FORBIDDEN_BACKUP_KEYS.has(key) && val !== undefined) {
      Object.defineProperty(clean, key, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true
      });
    }
  }

  if (!ALLOWED_TX_TYPES.has(clean.type) || !ALLOWED_ASSET_TYPES.has(clean.assetType)) {
    return null;
  }

  const amount = typeof clean.amount === 'number' ? clean.amount : parseFloat(clean.amount);
  const price = typeof clean.price === 'number' ? clean.price : parseFloat(clean.price);
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_FINITE_AMOUNT) return null;
  if (!Number.isFinite(price) || price < 0 || price > MAX_FINITE_AMOUNT) return null;
  clean.amount = amount;
  clean.price = price;

  ['valueIDR', 'valueUSD', 'total', 'manualPrice'].forEach((numField) => {
    if (clean[numField] !== undefined && clean[numField] !== null) {
      const parsed = typeof clean[numField] === 'number' ? clean[numField] : parseFloat(clean[numField]);
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_FINITE_AMOUNT) {
        clean[numField] = parsed;
      } else {
        delete clean[numField];
      }
    }
  });

  if (typeof clean.ticker === 'string') {
    clean.ticker = clean.ticker.trim().toUpperCase().slice(0, 40);
  }
  if (typeof clean.symbol === 'string') {
    clean.symbol = clean.symbol.trim().toUpperCase().slice(0, 40);
  }
  if (!clean.ticker && !clean.symbol) return null;

  let timestamp;
  if (clean.timestamp && typeof clean.timestamp === 'string') {
    const parsedDate = new Date(clean.timestamp);
    timestamp = Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date();
  } else if (clean.timestamp && typeof clean.timestamp.toDate === 'function') {
    const parsedDate = clean.timestamp.toDate();
    timestamp = (parsedDate instanceof Date && Number.isFinite(parsedDate.getTime())) ? parsedDate : new Date();
  } else {
    timestamp = new Date();
  }

  if (authenticatedUid) {
    clean.userId = authenticatedUid;
  }

  const safeDocId = isSafeFirestoreDocId(clean.id) ? clean.id : null;
  delete clean.id;

  return {
    safeDocId,
    record: clean,
    timestamp,
    isoTimestamp: timestamp.toISOString()
  };
}
