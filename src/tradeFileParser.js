// tradeFileParser.js — Robust parser for MT4/MT5 Strategy Tester Reports (HTML/XLSX/CSV), Generic Tables, and Supabase Ledger
import * as XLSX from 'xlsx';
import { extractMt5HtmlData, parseMt5Number } from './mt5HtmlParser.js';

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function normalizeCellText(cell) {
  return String(cell ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeHeader(cell) {
  return normalizeCellText(cell).toLowerCase();
}

function getPipSize(symbol) {
  const upper = String(symbol || '').toUpperCase();
  if (upper.includes('JPY')) return 0.01;
  if (upper.includes('XAU') || upper.includes('GOLD')) return 0.1;
  if (upper.includes('BTC') || upper.includes('ETH')) return 1.0;
  return 0.0001;
}

function computePips(symbol, side, entryPrice, exitPrice) {
  if (
    entryPrice === null ||
    exitPrice === null ||
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(exitPrice)
  ) {
    return 0;
  }
  const pipSize = getPipSize(symbol);
  const rawPips = side === 'sell' ? (entryPrice - exitPrice) / pipSize : (exitPrice - entryPrice) / pipSize;
  return Math.round(rawPips * 10) / 10;
}

function normalizeSide(raw) {
  const s = normalizeHeader(raw);
  if (s === 'buy' || s === 'long' || s.startsWith('buy ')) return 'buy';
  if (s === 'sell' || s === 'short' || s.startsWith('sell ')) return 'sell';
  return 'unknown';
}

function syntheticFallbackDate(oneBasedIndex) {
  return new Date(Date.UTC(2024, 0, 1 + oneBasedIndex));
}

function formatUtcDateKey(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Parses MT5 timestamps (`YYYY.MM.DD HH:MM:SS`) and date strings explicitly as UTC+0
 * so local machine timezone never shifts `00:00 UTC+0` day boundaries.
 */
function parseMt5TimestampUtc(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }

  const text = normalizeCellText(raw);
  if (!text) return null;

  // Respect explicit timezone designators (Z or +HH:MM / -HH:MM)
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  // Standard MT5 / ISO-like timestamp without timezone: parse explicitly as UTC+0
  const m = text.match(
    /^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/
  );
  if (m) {
    const year = Number.parseInt(m[1], 10);
    const month = Number.parseInt(m[2], 10);
    const day = Number.parseInt(m[3], 10);
    const hour = m[4] ? Number.parseInt(m[4], 10) : 0;
    const minute = m[5] ? Number.parseInt(m[5], 10) : 0;
    const second = m[6] ? Number.parseInt(m[6], 10) : 0;
    const ms = m[7] ? Number.parseInt(m[7].padEnd(3, '0'), 10) : 0;

    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      return null;
    }

    const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
    if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
      return null;
    }
    return d;
  }

  const fallback = new Date(text.replace(/\./g, '-'));
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

function findNextNonEmptyRowIdx(rows, startIdx) {
  for (let i = startIdx; i < rows.length; i++) {
    const row = rows[i];
    if (Array.isArray(row) && row.some((c) => normalizeCellText(c) !== '')) {
      return i;
    }
  }
  return -1;
}

const SECTION_BOUNDARY_LABELS = new Set([
  'positions',
  'open positions',
  'orders',
  'working orders',
  'deals',
  'results',
  'summary',
]);

function isSectionBoundaryRow(normRow) {
  const nonEmpty = normRow.filter(Boolean);
  return nonEmpty.length === 1 && SECTION_BOUNDARY_LABELS.has(nonEmpty[0]);
}

function extractAccountMetaFromRows(rows) {
  const meta = {
    name: null,
    currency: null,
    initialDeposit: null,
    balance: null,
    totalNetProfit: null,
    profitFactor: null,
  };

  const strMap = { name: 'name', currency: 'currency' };
  const numMap = {
    'initial deposit': 'initialDeposit',
    balance: 'balance',
    'total net profit': 'totalNetProfit',
    'profit factor': 'profitFactor',
  };

  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const normRow = row.map(normalizeHeader);
    const nonEmpty = normRow.filter(Boolean);
    if (nonEmpty.length === 0) continue;
    if (/^\d{4}[.\-/]\d{2}[.\-/]\d{2}\b/.test(nonEmpty[0])) continue;

    for (let j = 0; j < row.length; j++) {
      const rawLabel = normRow[j];
      if (!rawLabel) continue;
      const cleanLabel = rawLabel.replace(/:$/, '').trim();
      if (cleanLabel === 'balance' && !rawLabel.endsWith(':')) continue;

      const strKey = strMap[cleanLabel];
      const numKey = numMap[cleanLabel];
      if (!strKey && !numKey) continue;

      let value = null;
      for (let k = j + 1; k < row.length; k++) {
        const candidate = normalizeCellText(row[k]);
        if (candidate) {
          value = candidate;
          break;
        }
      }
      if (value === null) continue;

      if (strKey && meta[strKey] === null && !value.endsWith(':')) {
        meta[strKey] = value;
      } else if (numKey && meta[numKey] === null) {
        const parsed = parseMt5Number(value);
        if (parsed !== null) meta[numKey] = parsed;
      }
    }
  }

  return meta;
}

function findHeaderIndices(headerNorm, candidates) {
  const result = [];
  for (let i = 0; i < headerNorm.length; i++) {
    if (candidates.includes(headerNorm[i])) {
      result.push(i);
    }
  }
  return result;
}

function findFirstHeaderIdx(headerNorm, candidates) {
  return headerNorm.findIndex((h) => candidates.includes(h));
}

function parseMt5Positions(rows, headerIdx) {
  const headerNorm = (rows[headerIdx] || []).map(normalizeHeader);
  const timeIndices = findHeaderIndices(headerNorm, ['time']);
  const priceIndices = findHeaderIndices(headerNorm, ['price']);

  const explicitOpenTime = findFirstHeaderIdx(headerNorm, ['open time', 'opentime']);
  const explicitCloseTime = findFirstHeaderIdx(headerNorm, ['close time', 'closetime']);
  const openTimeIdx = explicitOpenTime !== -1 ? explicitOpenTime : (timeIndices[0] ?? -1);
  const closeTimeIdx =
    explicitCloseTime !== -1 ? explicitCloseTime : timeIndices.length >= 2 ? timeIndices[1] : -1;

  const explicitOpenPrice = findFirstHeaderIdx(headerNorm, ['open price', 'openprice']);
  const explicitClosePrice = findFirstHeaderIdx(headerNorm, ['close price', 'closeprice']);
  const openPriceIdx = explicitOpenPrice !== -1 ? explicitOpenPrice : (priceIndices[0] ?? -1);
  const closePriceIdx =
    explicitClosePrice !== -1 ? explicitClosePrice : priceIndices.length >= 2 ? priceIndices[1] : -1;

  const symbolIdx = findFirstHeaderIdx(headerNorm, ['symbol', 'item', 'pair', 'ticker']);
  const typeIdx = findFirstHeaderIdx(headerNorm, ['type', 'side', 'direction']);
  const volumeIdx = findFirstHeaderIdx(headerNorm, ['volume', 'lots', 'size', 'qty']);
  const slIdx = findFirstHeaderIdx(headerNorm, ['s / l', 's/l', 'sl', 'stop loss']);
  const tpIdx = findFirstHeaderIdx(headerNorm, ['t / p', 't/p', 'tp', 'take profit']);
  const commIdx = findFirstHeaderIdx(headerNorm, ['commission', 'comm']);
  const swapIdx = findFirstHeaderIdx(headerNorm, ['swap']);
  const profitIdx = findFirstHeaderIdx(headerNorm, ['profit', 'net profit', 'pnl']);
  const maeIdx = findFirstHeaderIdx(headerNorm, ['mae', 'max adverse excursion']);

  if (profitIdx === -1) return [];

  const trades = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!Array.isArray(r) || r.length === 0) continue;

    const normRow = r.map(normalizeHeader);
    if (isSectionBoundaryRow(normRow)) break;

    const nonEmptyFirst = normRow.find(Boolean) || '';
    if (!nonEmptyFirst) continue;
    if (
      nonEmptyFirst.startsWith('total') ||
      nonEmptyFirst.startsWith('summary') ||
      (nonEmptyFirst === 'time' && normRow.includes('profit'))
    ) {
      continue;
    }

    const typeVal = typeIdx !== -1 ? normRow[typeIdx] : '';
    if (['balance', 'credit', 'charge', 'commission', 'correction', 'bonus'].includes(typeVal)) {
      continue;
    }

    const grossProfit = parseMt5Number(r[profitIdx]);
    if (grossProfit === null) continue;

    const openDate = openTimeIdx !== -1 ? parseMt5TimestampUtc(r[openTimeIdx]) : null;
    const closeDate = closeTimeIdx !== -1 ? parseMt5TimestampUtc(r[closeTimeIdx]) : null;
    const hasTime = Boolean(closeDate || openDate);
    const rawSymbol = symbolIdx !== -1 ? normalizeCellText(r[symbolIdx]) : '';
    const side = normalizeSide(typeVal);
    // Skip trailing xlsx summary/totals rows with no timestamp, side, or symbol
    if (!hasTime && side === 'unknown' && !rawSymbol) {
      continue;
    }
    const date = closeDate || openDate || syntheticFallbackDate(trades.length + 1);

    const entryPrice = openPriceIdx !== -1 ? parseMt5Number(r[openPriceIdx]) : null;
    const exitPrice = closePriceIdx !== -1 ? parseMt5Number(r[closePriceIdx]) : null;
    const slPrice = slIdx !== -1 ? parseMt5Number(r[slIdx]) : null;
    const tpPrice = tpIdx !== -1 ? parseMt5Number(r[tpIdx]) : null;
    const commission = commIdx !== -1 ? (parseMt5Number(r[commIdx]) ?? 0) : 0;
    const swap = swapIdx !== -1 ? (parseMt5Number(r[swapIdx]) ?? 0) : 0;
    const netProfit = round2(grossProfit + commission + swap);
    const volume = volumeIdx !== -1 ? (parseMt5Number(r[volumeIdx]) ?? 0) : 0;
    const symbol = rawSymbol ? rawSymbol.toUpperCase() : 'UNKNOWN';
    const pips = computePips(symbol, side, entryPrice, exitPrice);
    const rawMae = maeIdx !== -1 ? parseMt5Number(r[maeIdx]) : null;

    trades.push({
      index: trades.length + 1,
      date,
      openDate,
      closeDate,
      hasTime,
      symbol,
      side,
      volume,
      entryPrice,
      exitPrice,
      slPrice,
      tpPrice,
      commission: round2(commission),
      swap: round2(swap),
      grossProfit: round2(grossProfit),
      profit: netProfit,
      pips,
      r: null,
      mae: rawMae,
      raw: r,
    });
  }

  return trades;
}

function consumeLotsFromQueue(queue, targetVol) {
  if (!queue || queue.length === 0) {
    return { matchedVol: 0, weightedPriceSum: 0, entryComm: 0, firstOpenTime: null, primarySide: 'unknown' };
  }

  let remainingToMatch = targetVol > 0 ? targetVol : Infinity;
  let matchedVol = 0;
  let weightedPriceSum = 0;
  let entryComm = 0;
  let firstOpenTime = null;
  let primarySide = 'unknown';

  while (queue.length > 0 && remainingToMatch > 1e-9) {
    const lot = queue[0];
    if (lot.volumeRemaining <= 1e-9) {
      queue.shift();
      continue;
    }

    if (firstOpenTime === null) firstOpenTime = lot.time;
    if (primarySide === 'unknown' && lot.side !== 'unknown') primarySide = lot.side;

    const take = targetVol > 0 ? Math.min(lot.volumeRemaining, remainingToMatch) : lot.volumeRemaining;
    lot.volumeRemaining -= take;
    matchedVol += take;
    weightedPriceSum += take * lot.price;
    entryComm += lot.commissionPerLot * take;

    if (targetVol <= 0) {
      queue.shift();
      break;
    }
    remainingToMatch -= take;

    if (lot.volumeRemaining <= 1e-9) {
      queue.shift();
    }
  }

  return { matchedVol, weightedPriceSum, entryComm, firstOpenTime, primarySide };
}

function normalizeTradeJoinId(raw) {
  const text = normalizeCellText(raw);
  if (!text) return '';
  if (/^[-—–]+$/.test(text) || /^0+(?:\.0+)?$/.test(text) || /^(?:n\/a|none|null)$/i.test(text)) {
    return '';
  }
  return text;
}

function parseMt5Deals(rows, headerIdx, detectedMeta) {
  const headerNorm = (rows[headerIdx] || []).map(normalizeHeader);

  const timeIdx = findFirstHeaderIdx(headerNorm, ['time', 'date']);
  const symbolIdx = findFirstHeaderIdx(headerNorm, ['symbol', 'item', 'pair']);
  const typeIdx = findFirstHeaderIdx(headerNorm, ['type', 'side']);
  const dirIdx = findFirstHeaderIdx(headerNorm, ['direction']);
  const volIdx = findFirstHeaderIdx(headerNorm, ['volume', 'lots', 'size']);
  const priceIdx = findFirstHeaderIdx(headerNorm, ['price']);
  const orderIdx = findFirstHeaderIdx(headerNorm, ['order']);
  const posIdx = findFirstHeaderIdx(headerNorm, ['position']);
  const commIdx = findFirstHeaderIdx(headerNorm, ['commission', 'comm']);
  const swapIdx = findFirstHeaderIdx(headerNorm, ['swap']);
  const profitIdx = findFirstHeaderIdx(headerNorm, ['profit']);
  const maeIdx = findFirstHeaderIdx(headerNorm, ['mae', 'max adverse excursion']);

  if (dirIdx === -1 || profitIdx === -1) return [];

  const openLotsBySymbol = new Map();
  const openLotsByPositionId = new Map();
  const openLotsByOrderId = new Map();
  const trades = [];

  const pushOpenLot = (lot) => {
    if (!openLotsBySymbol.has(lot.symbol)) openLotsBySymbol.set(lot.symbol, []);
    openLotsBySymbol.get(lot.symbol).push(lot);

    if (lot.positionId) {
      if (!openLotsByPositionId.has(lot.positionId)) openLotsByPositionId.set(lot.positionId, []);
      openLotsByPositionId.get(lot.positionId).push(lot);
    }
    if (lot.orderId) {
      if (!openLotsByOrderId.has(lot.orderId)) openLotsByOrderId.set(lot.orderId, []);
      openLotsByOrderId.get(lot.orderId).push(lot);
    }
  };

  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!Array.isArray(r) || r.length === 0) continue;

    const normRow = r.map(normalizeHeader);
    if (isSectionBoundaryRow(normRow)) break;

    const firstNonEmpty = normRow.find(Boolean) || '';
    if (!nonEmptyFirstCheck(firstNonEmpty, normRow)) continue;

    const typeStr = typeIdx !== -1 ? normRow[typeIdx] : '';
    if (['balance', 'credit', 'charge', 'commission', 'correction', 'bonus'].includes(typeStr)) {
      if (typeStr === 'balance' && detectedMeta && detectedMeta.initialDeposit === null) {
        const dep = parseMt5Number(r[profitIdx]);
        if (dep !== null && dep > 0) detectedMeta.initialDeposit = dep;
      }
      continue;
    }

    const dir = normRow[dirIdx] || '';
    if (!dir) continue;

    const dealTime = timeIdx !== -1 ? parseMt5TimestampUtc(r[timeIdx]) : null;
    const rawSymbol = symbolIdx !== -1 ? normalizeCellText(r[symbolIdx]) : '';
    const symbol = rawSymbol ? rawSymbol.toUpperCase() : 'XAUUSD';
    const dealSide = normalizeSide(typeStr);
    const dealVol = volIdx !== -1 ? (parseMt5Number(r[volIdx]) ?? 0) : 0;
    const dealPrice = priceIdx !== -1 ? parseMt5Number(r[priceIdx]) : null;
    const positionId = posIdx !== -1 ? normalizeTradeJoinId(r[posIdx]) : '';
    const orderId = orderIdx !== -1 ? normalizeTradeJoinId(r[orderIdx]) : '';
    const dealComm = commIdx !== -1 ? (parseMt5Number(r[commIdx]) ?? 0) : 0;
    const dealSwap = swapIdx !== -1 ? (parseMt5Number(r[swapIdx]) ?? 0) : 0;
    const grossProfit = parseMt5Number(r[profitIdx]);
    const rawMae = maeIdx !== -1 ? parseMt5Number(r[maeIdx]) : null;

    if (dir === 'in') {
      if (dealVol <= 0 && dealPrice === null) continue;
      const effectiveVol = dealVol > 0 ? dealVol : 1;
      pushOpenLot({
        time: dealTime,
        symbol,
        side: dealSide,
        volumeRemaining: effectiveVol,
        price: dealPrice ?? 0,
        commissionPerLot: dealComm / effectiveVol,
        positionId,
        orderId,
      });
      continue;
    }

    if (dir === 'out' || dir === 'out by' || dir === 'in/out') {
      if (grossProfit === null) continue;

      let queue = null;
      if (positionId && openLotsByPositionId.has(positionId)) {
        queue = openLotsByPositionId.get(positionId);
      } else if (orderId && openLotsByOrderId.has(orderId)) {
        queue = openLotsByOrderId.get(orderId);
      } else {
        queue = openLotsBySymbol.get(symbol);
      }

      let consumed = consumeLotsFromQueue(queue, dealVol);
      // If Position/Order queue was partially empty, fall back to symbol FIFO for remainder
      if (consumed.matchedVol < dealVol - 1e-9 && queue !== openLotsBySymbol.get(symbol)) {
        const extra = consumeLotsFromQueue(openLotsBySymbol.get(symbol), dealVol - consumed.matchedVol);
        if (extra.matchedVol > 0) {
          consumed = {
            matchedVol: consumed.matchedVol + extra.matchedVol,
            weightedPriceSum: consumed.weightedPriceSum + extra.weightedPriceSum,
            entryComm: consumed.entryComm + extra.entryComm,
            firstOpenTime: consumed.firstOpenTime || extra.firstOpenTime,
            primarySide: consumed.primarySide !== 'unknown' ? consumed.primarySide : extra.primarySide,
          };
        }
      }

      const exitPrice = dealPrice;
      const entryPrice =
        consumed.matchedVol > 0 ? consumed.weightedPriceSum / consumed.matchedVol : exitPrice;
      const closedVol = consumed.matchedVol > 0 ? consumed.matchedVol : dealVol;

      const closeCommShare =
        dir === 'in/out' && dealVol > 0 && consumed.matchedVol > 0
          ? dealComm * Math.min(1, consumed.matchedVol / dealVol)
          : dealComm;
      const totalCommission = consumed.entryComm + closeCommShare;
      const netProfit = round2(grossProfit + totalCommission + dealSwap);

      const tradeSide =
        consumed.primarySide !== 'unknown'
          ? consumed.primarySide
          : dealSide === 'sell'
            ? 'buy'
            : dealSide === 'buy'
              ? 'sell'
              : 'unknown';

      const openDate = consumed.firstOpenTime || null;
      const closeDate = dealTime || null;
      const hasTime = Boolean(closeDate || openDate);
      const date = closeDate || openDate || syntheticFallbackDate(trades.length + 1);
      const pips = computePips(symbol, tradeSide, entryPrice, exitPrice);

      trades.push({
        index: trades.length + 1,
        date,
        openDate,
        closeDate,
        hasTime,
        symbol,
        side: tradeSide,
        volume: round4(closedVol),
        entryPrice: entryPrice !== null ? round4(entryPrice) : null,
        exitPrice: exitPrice !== null ? round4(exitPrice) : null,
        slPrice: null,
        tpPrice: null,
        commission: round2(totalCommission),
        swap: round2(dealSwap),
        grossProfit: round2(grossProfit),
        profit: netProfit,
        pips,
        r: null,
        mae: rawMae,
        raw: r,
      });

      if (dir === 'in/out' && dealVol - consumed.matchedVol > 1e-9) {
        const remVol = dealVol - consumed.matchedVol;
        pushOpenLot({
          time: dealTime,
          symbol,
          side: dealSide,
          volumeRemaining: remVol,
          price: dealPrice ?? 0,
          commissionPerLot: dealVol > 0 ? dealComm / dealVol : 0,
          positionId,
          orderId,
        });
      }
    }
  }

  return trades;
}

function nonEmptyFirstCheck(firstNonEmpty, normRow) {
  if (!firstNonEmpty) return false;
  if (firstNonEmpty.startsWith('total') || firstNonEmpty.startsWith('summary')) return false;
  if (firstNonEmpty === 'time' && normRow.includes('profit') && normRow.includes('direction')) return false;
  return true;
}

function parseGenericRows(rows, headerIdx, filename, header) {
  const headerLower = header.map(normalizeHeader);
  const colIdx = {
    profit: headerLower.findIndex((c) =>
      ['profit', 'net profit', 'p&l', 'pnl', 'gain', 'net'].includes(c)
    ),
    r: headerLower.findIndex((c) =>
      ['r', 'r-multiple', 'r_multiple', 'r-unit', 'rmultiple', 'r multiple'].includes(c)
    ),
    time: headerLower.findIndex((c) =>
      ['close time', 'closetime', 'exit time', 'time', 'date', 'timestamp', 'open time'].includes(c)
    ),
    openTime: headerLower.findIndex((c) => ['open time', 'opentime', 'entry time'].includes(c)),
    symbol: headerLower.findIndex((c) => ['symbol', 'pair', 'ticker', 'item'].includes(c)),
    side: headerLower.findIndex((c) => ['type', 'side', 'direction'].includes(c)),
    volume: headerLower.findIndex((c) => ['volume', 'lots', 'size', 'qty'].includes(c)),
    comm: headerLower.findIndex((c) => ['commission', 'comm'].includes(c)),
    swap: headerLower.findIndex((c) => ['swap'].includes(c)),
    entryPrice: headerLower.findIndex((c) => ['open price', 'entry price', 'entry', 'px_in'].includes(c)),
    exitPrice: headerLower.findIndex((c) => ['close price', 'exit price', 'exit', 'px_out'].includes(c)),
    mae: headerLower.findIndex((c) => ['mae', 'max adverse excursion'].includes(c)),
  };

  if (colIdx.profit === -1 && colIdx.r === -1) {
    throw new Error(
      `Could not detect a 'Profit' or 'R' column in file: ${filename}. Available headers: ${header.join(', ')}`
    );
  }

  const trades = [];
  for (let i = headerIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!Array.isArray(r) || r.length === 0) continue;

    const firstCell = normalizeHeader(r[0]);
    if (firstCell.startsWith('total') || firstCell.startsWith('balance') || firstCell.startsWith('summary')) {
      continue;
    }

    const grossProfit = colIdx.profit !== -1 ? parseMt5Number(r[colIdx.profit]) : null;
    const rUnit = colIdx.r !== -1 ? parseMt5Number(r[colIdx.r]) : null;
    if (grossProfit === null && rUnit === null) continue;

    const commission = colIdx.comm !== -1 ? (parseMt5Number(r[colIdx.comm]) ?? 0) : 0;
    const swap = colIdx.swap !== -1 ? (parseMt5Number(r[colIdx.swap]) ?? 0) : 0;
    const netProfit =
      grossProfit !== null ? round2(grossProfit + commission + swap) : round2((rUnit || 0) * 100);

    const closeDate = colIdx.time !== -1 ? parseMt5TimestampUtc(r[colIdx.time]) : null;
    const openDate = colIdx.openTime !== -1 ? parseMt5TimestampUtc(r[colIdx.openTime]) : null;
    const hasTime = Boolean(closeDate || openDate);
    const date = closeDate || openDate || syntheticFallbackDate(trades.length + 1);

    const symbol =
      colIdx.symbol !== -1 && normalizeCellText(r[colIdx.symbol])
        ? normalizeCellText(r[colIdx.symbol]).toUpperCase()
        : 'Trade';
    const side = colIdx.side !== -1 ? normalizeSide(r[colIdx.side]) : 'unknown';
    const volume = colIdx.volume !== -1 ? (parseMt5Number(r[colIdx.volume]) ?? 0) : 0;
    const entryPrice = colIdx.entryPrice !== -1 ? parseMt5Number(r[colIdx.entryPrice]) : null;
    const exitPrice = colIdx.exitPrice !== -1 ? parseMt5Number(r[colIdx.exitPrice]) : null;
    const rawMae = colIdx.mae !== -1 ? parseMt5Number(r[colIdx.mae]) : null;
    const pips =
      entryPrice !== null && exitPrice !== null ? computePips(symbol, side, entryPrice, exitPrice) : 0;

    trades.push({
      index: trades.length + 1,
      date,
      openDate,
      closeDate,
      hasTime,
      symbol,
      side,
      volume,
      entryPrice,
      exitPrice,
      slPrice: null,
      tpPrice: null,
      commission: round2(commission),
      swap: round2(swap),
      grossProfit: grossProfit !== null ? round2(grossProfit) : netProfit,
      profit: netProfit,
      pips,
      r: rUnit,
      mae: rawMae,
      raw: r,
    });
  }

  return trades;
}

/**
 * Parses an uploaded File or `{ name, arrayBuffer() }` / `{ name, buffer }` (html, htm, xlsx, xls, csv)
 * into a normalized dataset with UTC+0 day-blocks and account metadata.
 */
export async function parseTradeFile(fileOrInput, options = {}) {
  if (!fileOrInput) {
    throw new Error('No trade file provided.');
  }

  const filename = fileOrInput.name || 'uploaded-report';
  let rawSource;
  if (typeof fileOrInput.arrayBuffer === 'function') {
    rawSource = await fileOrInput.arrayBuffer();
  } else if (fileOrInput instanceof ArrayBuffer || ArrayBuffer.isView(fileOrInput)) {
    rawSource = fileOrInput;
  } else if (fileOrInput.buffer !== undefined) {
    rawSource = fileOrInput.buffer;
  } else {
    throw new Error('Unsupported file input: expected File or { name, arrayBuffer / buffer }.');
  }

  const buffer = ArrayBuffer.isView(rawSource)
    ? rawSource.buffer.slice(rawSource.byteOffset, rawSource.byteOffset + rawSource.byteLength)
    : rawSource;

  if (/\.html?$/i.test(filename)) {
    const { accountMeta, rows, hasPositionsSection, hasDealsSection } = extractMt5HtmlData(buffer);
    return extractTradesFromRows(rows, filename, {
      ...options,
      accountMeta,
      hasPositionsSection,
      hasDealsSection,
    });
  }

  const bytes = new Uint8Array(buffer);
  const workbook = XLSX.read(bytes, { type: 'array', cellDates: true });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) {
    throw new Error(`No worksheets found in ${filename}.`);
  }
  const worksheet = workbook.Sheets[sheetName];
  const rawRows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: null });

  return extractTradesFromRows(rawRows, filename, options);
}

/**
 * Normalizes table rows into trade data, supporting MT5 Positions, MT5 Deals, and Generic Tables.
 */
export function extractTradesFromRows(rows, filename = '', options = {}) {
  if (!rows || rows.length < 2) {
    throw new Error('File appears to be empty or has insufficient rows.');
  }

  let positionsHeaderIdx = -1;
  let dealsHeaderIdx = -1;
  let genericHeaderIdx = -1;
  let detectedInputSl = null;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || [];

    if (detectedInputSl === null) {
      for (const cell of row) {
        if (typeof cell === 'string') {
          const match = cell.match(/(?:inpslpips|inpsl)\s*[:=]\s*([0-9.]+)/i);
          if (match && Number.parseFloat(match[1]) > 0) {
            detectedInputSl = Number.parseFloat(match[1]);
          }
        }
      }
    }

    const strRow = row.map(normalizeHeader);
    const nonEmpty = strRow.filter(Boolean);
    if (nonEmpty.length === 0) continue;

    if (
      positionsHeaderIdx === -1 &&
      nonEmpty.length <= 2 &&
      nonEmpty.some((c) => c === 'positions' || c === 'open positions')
    ) {
      const nextIdx = findNextNonEmptyRowIdx(rows, i + 1);
      if (nextIdx !== -1) {
        const nextNorm = rows[nextIdx].map(normalizeHeader);
        if (nextNorm.includes('profit') && (nextNorm.includes('symbol') || nextNorm.includes('time'))) {
          positionsHeaderIdx = nextIdx;
        }
      }
    }

    if (
      positionsHeaderIdx === -1 &&
      strRow.includes('profit') &&
      strRow.includes('symbol') &&
      !strRow.includes('direction') &&
      (findHeaderIndices(strRow, ['time']).length >= 2 ||
        (strRow.includes('open time') && strRow.includes('close time')) ||
        strRow.includes('position'))
    ) {
      positionsHeaderIdx = i;
    }

    if (dealsHeaderIdx === -1 && nonEmpty.length <= 2 && strRow.includes('deals')) {
      const nextIdx = findNextNonEmptyRowIdx(rows, i + 1);
      if (nextIdx !== -1) {
        dealsHeaderIdx = nextIdx;
      }
    }

    if (dealsHeaderIdx === -1 && strRow.includes('direction') && strRow.includes('profit')) {
      dealsHeaderIdx = i;
    }

    if (
      genericHeaderIdx === -1 &&
      (strRow.includes('profit') ||
        strRow.includes('net profit') ||
        strRow.includes('p&l') ||
        strRow.includes('pnl') ||
        strRow.includes('r')) &&
      (strRow.includes('time') ||
        strRow.includes('date') ||
        strRow.includes('close time') ||
        strRow.includes('open time'))
    ) {
      genericHeaderIdx = i;
    }
  }

  const accountMeta = options.accountMeta
    ? { ...options.accountMeta }
    : extractAccountMetaFromRows(rows);

  let trades = [];
  if (positionsHeaderIdx !== -1) {
    trades = parseMt5Positions(rows, positionsHeaderIdx);
  }
  if (trades.length === 0 && dealsHeaderIdx !== -1) {
    trades = parseMt5Deals(rows, dealsHeaderIdx, accountMeta);
  }
  if (trades.length === 0) {
    const fallbackHeaderIdx = genericHeaderIdx !== -1 ? genericHeaderIdx : 0;
    const fallbackHeader = (rows[fallbackHeaderIdx] || []).map(normalizeCellText);
    trades = parseGenericRows(rows, fallbackHeaderIdx, filename, fallbackHeader);
  }

  if (trades.length === 0) {
    throw new Error(`No trade records found in ${filename}.`);
  }

  // --- SMART 1R (Risk Unit) DETERMINATION ---
  const dollarLosses = trades
    .map((t) => t.profit)
    .filter((p) => p < 0)
    .map((p) => Math.abs(p));
  dollarLosses.sort((a, b) => a - b);
  const medianDollarLoss =
    dollarLosses.length > 0 ? dollarLosses[Math.floor(dollarLosses.length / 2)] : 100;

  let riskMode = 'USD';
  let finalRiskValue;

  if (options.slPips) {
    riskMode = 'PIPS';
    finalRiskValue = options.slPips;
  } else if (detectedInputSl && detectedInputSl > 0) {
    riskMode = 'PIPS';
    finalRiskValue = detectedInputSl;
  } else {
    riskMode = 'USD';
    // Prevent cent/micro accounts (< $0.50 median loss) from collapsing to 0
    finalRiskValue = Math.max(0.01, medianDollarLoss);
  }

  if (riskMode === 'PIPS') {
    for (const t of trades) {
      t.r = round4((t.pips || 0) / finalRiskValue);
    }
  } else {
    for (const t of trades) {
      if (t.r === null || t.r === undefined || Number.isNaN(t.r)) {
        t.r = round4(t.profit / finalRiskValue);
      }
    }
  }

  // Detect In-Sample / Out-of-Sample tag from filename if present
  let fileSampleTag = 'ALL';
  const lowerName = filename.toLowerCase();
  const isTagIS =
    /(?:^|[_\- .])(in[-_ ]?sample|is|file[-_ ]?a)(?:[_\- .]|$)/i.test(lowerName) ||
    lowerName.endsWith('_a') ||
    lowerName.includes('_a.');
  const isTagOOS =
    /(?:^|[_\- .])(out[-_ ]?of[-_ ]?sample|oos|file[-_ ]?b)(?:[_\- .]|$)/i.test(lowerName) ||
    lowerName.endsWith('_b') ||
    lowerName.includes('_b.');

  if (isTagIS && !isTagOOS) {
    fileSampleTag = 'IS';
  } else if (isTagOOS && !isTagIS) {
    fileSampleTag = 'OOS';
  }

  const detectedRisk = {
    mode: riskMode,
    value: finalRiskValue,
    label: riskMode === 'PIPS' ? `${finalRiskValue} pips` : `$${finalRiskValue.toLocaleString('en-US')}`,
  };

  return buildTradeDataset(trades, filename, fileSampleTag, { accountMeta, detectedRisk });
}

/**
 * Groups timestamped trades into contiguous UTC+0 calendar-day blocks spanning
 * from the first trade date through the last trade date (preserving zero-trade days).
 */
export function buildDayBlocks(trades) {
  if (!Array.isArray(trades) || trades.length === 0) {
    return {
      hasTimestamps: false,
      calendarDayBlocks: [],
      activeDayBlocks: [],
      calendarDaysSpan: 0,
      activeDays: 0,
      avgTradesPerActiveDay: 0,
    };
  }

  const timestampedTrades = trades.filter(
    (t) => t && t.hasTime !== false && t.date instanceof Date && !Number.isNaN(t.date.getTime())
  );

  const hasTimestamps = timestampedTrades.length / trades.length >= 0.8;
  if (!hasTimestamps || timestampedTrades.length === 0) {
    return {
      hasTimestamps: false,
      calendarDayBlocks: [],
      activeDayBlocks: [],
      calendarDaysSpan: 0,
      activeDays: 0,
      avgTradesPerActiveDay: 0,
    };
  }

  const sorted = [...timestampedTrades].sort((a, b) => a.date.getTime() - b.date.getTime());
  const byDayKey = new Map();

  let minDayMs = Infinity;
  let maxDayMs = -Infinity;

  for (const t of sorted) {
    const dayMs = Date.UTC(t.date.getUTCFullYear(), t.date.getUTCMonth(), t.date.getUTCDate());
    if (dayMs < minDayMs) minDayMs = dayMs;
    if (dayMs > maxDayMs) maxDayMs = dayMs;

    const key = formatUtcDateKey(t.date);
    if (!byDayKey.has(key)) byDayKey.set(key, []);
    byDayKey.get(key).push(t);
  }

  const ONE_DAY_MS = 86400000;
  const calendarDayBlocks = [];
  for (let ms = minDayMs; ms <= maxDayMs; ms += ONE_DAY_MS) {
    const key = formatUtcDateKey(new Date(ms));
    const dayTrades = byDayKey.get(key) || [];
    const netProfitUsd = round2(dayTrades.reduce((sum, t) => sum + (t.profit || 0), 0));
    const netR = round4(dayTrades.reduce((sum, t) => sum + (t.r || 0), 0));

    calendarDayBlocks.push({
      dateKey: key,
      trades: dayTrades,
      tradeCount: dayTrades.length,
      netProfitUsd,
      netR,
      isTradingDay: dayTrades.length > 0,
    });
  }

  const activeDayBlocks = calendarDayBlocks.filter((d) => d.isTradingDay);
  const calendarDaysSpan = calendarDayBlocks.length;
  const activeDays = activeDayBlocks.length;
  const avgTradesPerActiveDay = activeDays > 0 ? round2(sorted.length / activeDays) : 0;

  return {
    hasTimestamps: true,
    calendarDayBlocks,
    activeDayBlocks,
    calendarDaysSpan,
    activeDays,
    avgTradesPerActiveDay,
  };
}

/**
 * Builds dataset structure for Monte Carlo and Prop Firm engines while preserving
 * all legacy fields consumed by MonteCarloSimulator.jsx.
 */
export function buildTradeDataset(trades, sourceName = 'Uploaded Data', sampleTag = 'ALL', extras = {}) {
  const sortedTrades = [...trades].sort((a, b) => a.date - b.date);
  const R = sortedTrades.map((t) => t.r);
  const profits = sortedTrades.map((t) => t.profit);
  const dates = sortedTrades.map((t) => t.date);

  const wins = R.filter((r) => r > 0);
  const losses = R.filter((r) => r <= 0);
  const grossProfitR = wins.reduce((a, b) => a + b, 0);
  const grossLossR = Math.abs(losses.reduce((a, b) => a + b, 0));

  const totalTrades = sortedTrades.length;
  const winRate = totalTrades > 0 ? (wins.length / totalTrades) * 100 : 0;
  const profitFactor = grossLossR > 0 ? grossProfitR / grossLossR : grossProfitR > 0 ? 99 : 0;
  const avgR = totalTrades > 0 ? R.reduce((a, b) => a + b, 0) / totalTrades : 0;
  const totalProfitUsd = profits.reduce((a, b) => a + b, 0);
  const totalR = R.reduce((a, b) => a + b, 0);

  const startDate = sortedTrades.length > 0 ? sortedTrades[0].date : new Date();
  const endDate = sortedTrades.length > 0 ? sortedTrades[sortedTrades.length - 1].date : new Date();

  const totalMonths = Math.max(
    1,
    (endDate.getUTCFullYear() - startDate.getUTCFullYear()) * 12 +
      (endDate.getUTCMonth() - startDate.getUTCMonth()) +
      1
  );

  const month_idx = [];
  const year_idx = [];
  const dateStrings = [];
  const pnl = [];
  const mae = [];
  const qty = [];
  const px_in = [];
  const px_out = [];
  const is_sl = [];
  const pips = [];
  const stop_usd = [];
  const uniqueYearsSet = new Set();
  const uniqueMonthsSet = new Set();

  const dollarLosses = profits.filter((p) => p < 0).map((p) => Math.abs(p));
  dollarLosses.sort((a, b) => a - b);
  const medianLossUsd = dollarLosses.length > 0 ? dollarLosses[Math.floor(dollarLosses.length / 2)] : 1000;

  let hasMae = false;

  for (let i = 0; i < sortedTrades.length; i++) {
    const t = sortedTrades[i];
    const yVal = t.date.getUTCFullYear();
    const m = (yVal - startDate.getUTCFullYear()) * 12 + t.date.getUTCMonth();
    const y = yVal - startDate.getUTCFullYear();
    month_idx.push(m);
    year_idx.push(y);

    const mVal = `${yVal}-${String(t.date.getUTCMonth() + 1).padStart(2, '0')}`;
    const dVal = `${mVal}-${String(t.date.getUTCDate()).padStart(2, '0')}`;
    uniqueYearsSet.add(yVal);
    uniqueMonthsSet.add(mVal);
    dateStrings.push(dVal);

    pnl.push(t.profit);
    pips.push(t.pips !== undefined && t.pips !== null ? t.pips : (t.r || 0) * 10);
    qty.push(t.volume || 1);
    px_in.push(t.entryPrice ?? 100);
    px_out.push(t.exitPrice ?? 100);

    const isLoss = t.profit < 0;
    is_sl.push(isLoss);
    stop_usd.push(medianLossUsd);

    // Keep trade.mae as null when source lacks MAE, while populating dataset.mae
    // with the legacy MonteCarloSimulator.jsx fallback.
    if (t.mae !== undefined && t.mae !== null && Number.isFinite(t.mae)) {
      hasMae = true;
      mae.push(t.mae <= 0 ? t.mae : -t.mae);
    } else {
      mae.push(isLoss ? Math.min(t.profit, -medianLossUsd) : -0.3 * medianLossUsd);
    }
  }

  const years = Array.from(uniqueYearsSet).sort((a, b) => a - b);
  const months = Array.from(uniqueMonthsSet).sort();
  const dayBlocks = buildDayBlocks(sortedTrades);

  const reportSummary = {
    totalTrades,
    calendarDaysSpan: dayBlocks.calendarDaysSpan,
    activeDays: dayBlocks.activeDays,
    avgTradesPerActiveDay: dayBlocks.avgTradesPerActiveDay,
    winRate: Number(winRate.toFixed(1)),
    profitFactor: Number(profitFactor.toFixed(2)),
    netProfitUsd: round2(totalProfitUsd),
    totalR: round2(totalR),
    avgR: round2(avgR),
    hasTimestamps: dayBlocks.hasTimestamps,
    hasMae,
  };

  const dataset = {
    sourceName,
    sampleTag,
    trades: sortedTrades,
    N: totalTrades,
    M: totalMonths,
    R,
    profits,
    dates,
    month_idx,
    year_idx,
    date: dateStrings,
    pnl,
    mae,
    qty,
    px_in,
    px_out,
    is_sl,
    pips,
    stop_usd,
    years,
    months,
    startDate,
    endDate,
    accountMeta: extras?.accountMeta ?? null,
    hasTimestamps: dayBlocks.hasTimestamps,
    hasMae,
    calendarDayBlocks: dayBlocks.calendarDayBlocks,
    activeDayBlocks: dayBlocks.activeDayBlocks,
    reportSummary,
    stats: {
      totalTrades,
      winsCount: wins.length,
      lossesCount: losses.length,
      winRate: winRate.toFixed(1),
      profitFactor: profitFactor.toFixed(2),
      avgR: avgR.toFixed(2),
      totalProfit: totalProfitUsd.toFixed(2),
      totalR: totalR.toFixed(1),
      startDateStr: startDate.toLocaleDateString('en-GB', { timeZone: 'UTC' }),
      endDateStr: endDate.toLocaleDateString('en-GB', { timeZone: 'UTC' }),
      spanMonths: totalMonths,
    },
  };

  if (extras?.detectedRisk) {
    dataset.detectedRisk = extras.detectedRisk;
  }

  return dataset;
}

/**
 * Recomputes trade.r, dataset.R, dayBlocks netR, and summary stats when the user
 * overrides the 1R ($) reference in the UI.
 */
export function recomputeDatasetWith1R(dataset, oneRUsd) {
  if (!dataset || !Array.isArray(dataset.trades)) {
    throw new Error('Cannot recompute 1R: invalid dataset.');
  }
  const safeOneR = Number(oneRUsd);
  if (!Number.isFinite(safeOneR) || safeOneR <= 0) {
    throw new Error('1R reference ($) must be a positive number.');
  }

  const updatedTrades = dataset.trades.map((t) => ({
    ...t,
    r: round4((t.profit || 0) / safeOneR),
  }));

  return buildTradeDataset(updatedTrades, dataset.sourceName, dataset.sampleTag, {
    accountMeta: dataset.accountMeta ?? null,
    detectedRisk: {
      mode: 'USD',
      value: safeOneR,
      label: `$${safeOneR.toLocaleString('en-US')}`,
    },
  });
}

/**
 * Splits a single dataset into In-Sample (IS) and Out-of-Sample (OOS) by split date or percentage.
 */
export function splitDataset(dataset, splitBy = 'date', splitVal = '2022-01-01') {
  const { trades, sourceName } = dataset;
  let isTrades = [];
  let oosTrades = [];

  if (splitBy === 'date') {
    const cutoff = parseMt5TimestampUtc(splitVal) || new Date(splitVal);
    isTrades = trades.filter((t) => t.date < cutoff);
    oosTrades = trades.filter((t) => t.date >= cutoff);
  } else {
    const ratio = typeof splitVal === 'number' ? splitVal : 0.7;
    const splitIdx = Math.floor(trades.length * ratio);
    isTrades = trades.slice(0, splitIdx);
    oosTrades = trades.slice(splitIdx);
  }

  const extras = {
    accountMeta: dataset.accountMeta ?? null,
    detectedRisk: dataset.detectedRisk,
  };

  const isDataset =
    isTrades.length > 0 ? buildTradeDataset(isTrades, `${sourceName} (In-Sample)`, 'IS', extras) : null;
  const oosDataset =
    oosTrades.length > 0 ? buildTradeDataset(oosTrades, `${sourceName} (Out-of-Sample)`, 'OOS', extras) : null;

  return { isDataset, oosDataset };
}

/**
 * Combines two datasets (e.g. File A and File B) into a unified dataset.
 */
export function combineDatasets(isDataset, oosDataset) {
  const combinedTrades = [...isDataset.trades, ...oosDataset.trades].sort((a, b) => a.date - b.date);
  return buildTradeDataset(combinedTrades, 'Combined (IS + OOS)', 'ALL', {
    accountMeta: isDataset?.accountMeta ?? oosDataset?.accountMeta ?? null,
    detectedRisk: isDataset?.detectedRisk ?? oosDataset?.detectedRisk,
  });
}

/**
 * Builds dataset from Supabase ledger.
 */
export function buildDatasetFromSupabase(records) {
  if (!records || records.length === 0) {
    throw new Error('No trades found in database.');
  }

  const validRecords = records.filter(
    (r) => r.status && ['TP', 'SL', 'TRIGGERED', 'CLOSE', 'ACTIVE'].includes(r.status)
  );

  const trades = validRecords.map((r, i) => {
    let rMultiple = 0;
    let profit = 0;

    if (r.status === 'TP') {
      if (r.take_profit_price && r.stop_loss_price && r.order_price) {
        const risk = Math.abs(r.order_price - r.stop_loss_price);
        const reward = Math.abs(r.take_profit_price - r.order_price);
        rMultiple = risk > 0 ? reward / risk : 2.0;
      } else {
        rMultiple = 2.0;
      }
      profit = rMultiple * 100;
    } else if (r.status === 'SL') {
      rMultiple = -1.0;
      profit = -100;
    } else if (r.status === 'CLOSE') {
      rMultiple = 0.5;
      profit = 50;
    } else {
      rMultiple = 0.0;
      profit = 0;
    }

    const parsedDate = r.created_at ? parseMt5TimestampUtc(r.created_at) : null;
    const hasTime = Boolean(parsedDate);
    const date = parsedDate || syntheticFallbackDate(i + 1);

    return {
      index: i + 1,
      date,
      openDate: parsedDate,
      closeDate: parsedDate,
      hasTime,
      profit,
      r: rMultiple,
      symbol: r.pair_name || 'Trade',
      mae: null,
      raw: r,
    };
  });

  return buildTradeDataset(trades, 'Supabase Ledger');
}
