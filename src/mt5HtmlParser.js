// mt5HtmlParser.js — Pure-JS UTF-16/UTF-8 MT5 HTML report decoder & table extractor
// Runs identically in browser, Web Worker, and Node.js without window.DOMParser.

const NAMED_ENTITIES = {
  nbsp: '\u00a0',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  minus: '\u2212',
  ndash: '\u2013',
  mdash: '\u2014',
};

function decodeHtmlEntities(text) {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    const replacement = NAMED_ENTITIES[named.toLowerCase()];
    return replacement !== undefined ? replacement : full;
  });
}

function decodeUtf16BeBytes(bytes) {
  const evenLen = bytes.length - (bytes.length % 2);
  const swapped = new Uint8Array(evenLen);
  for (let i = 0; i < evenLen; i += 2) {
    swapped[i] = bytes[i + 1];
    swapped[i + 1] = bytes[i];
  }
  return new TextDecoder('utf-16le').decode(swapped);
}

function detectUtf16WithoutBom(bytes) {
  const sampleLen = Math.min(bytes.length, 4096);
  const pairs = Math.floor(sampleLen / 2);
  if (pairs < 2) return null;

  let evenZeros = 0;
  let oddZeros = 0;
  for (let i = 0; i < pairs * 2; i += 2) {
    if (bytes[i] === 0) evenZeros++;
    if (bytes[i + 1] === 0) oddZeros++;
  }

  const evenRatio = evenZeros / pairs;
  const oddRatio = oddZeros / pairs;

  if (oddRatio > 0.3 && evenRatio < 0.1) return 'utf-16le';
  if (evenRatio > 0.3 && oddRatio < 0.1) return 'utf-16be';
  return null;
}

/**
 * Decodes an HTML report ArrayBuffer (or Uint8Array) handling UTF-16LE/BE/UTF-8 BOMs,
 * null-byte heuristics, and <meta charset=...> fallback.
 * @param {ArrayBuffer | Uint8Array} buffer
 * @returns {string}
 */
export function decodeHtmlBuffer(buffer) {
  if (!buffer) return '';
  const bytes =
    buffer instanceof Uint8Array
      ? buffer
      : ArrayBuffer.isView(buffer)
        ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        : new Uint8Array(buffer);
  if (bytes.length === 0) return '';

  // 1. BOM inspection
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return decodeUtf16BeBytes(bytes.subarray(2));
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }

  // 2. Null-byte prevalence heuristic for BOM-less UTF-16
  const inferredUtf16 = detectUtf16WithoutBom(bytes);
  if (inferredUtf16 === 'utf-16le') {
    return new TextDecoder('utf-16le').decode(bytes);
  }
  if (inferredUtf16 === 'utf-16be') {
    return decodeUtf16BeBytes(bytes);
  }

  // 3. UTF-8 decode + <meta charset=...> fallback
  const utf8Text = new TextDecoder('utf-8').decode(bytes);
  const headSlice = utf8Text.slice(0, 2048).replaceAll('\0', '');
  const metaMatch = headSlice.match(/<meta\b[^>]*\bcharset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)/i);

  if (metaMatch) {
    const charset = metaMatch[1].toLowerCase();
    const hasNullBytes = bytes.includes(0);
    if (charset === 'utf-16be' && hasNullBytes) {
      return decodeUtf16BeBytes(bytes);
    }
    if ((charset === 'utf-16' || charset === 'utf-16le') && hasNullBytes) {
      return new TextDecoder('utf-16le').decode(bytes);
    }
    if (charset !== 'utf-8' && charset !== 'utf8' && !charset.startsWith('utf-16')) {
      try {
        return new TextDecoder(charset).decode(bytes);
      } catch {
        // Unsupported encoding label — keep UTF-8 fallback
      }
    }
  }

  return utf8Text;
}

/**
 * Parses an MT5 numeric string (handling space/nbsp thousands separators,
 * Unicode minus \u2212, and comma vs dot decimals) into a Number or null.
 * @param {string | number | null | undefined} raw
 * @returns {number | null}
 */
export function parseMt5Number(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }

  let s = String(raw)
    .replace(/\u2212/g, '-')
    .replace(/[\s\u00a0\u202f\u2009]+/g, '')
    .trim();

  if (!s) return null;

  const hasComma = s.includes(',');
  const hasDot = s.includes('.');

  if (hasComma && hasDot) {
    if (s.lastIndexOf('.') > s.lastIndexOf(',')) {
      s = s.replace(/,/g, '');
    } else {
      s = s.replace(/\./g, '').replace(/,/g, '.');
    }
  } else if (hasComma) {
    if (/^[+-]?\d{1,3}(,\d{3})+$/.test(s)) {
      s = s.replace(/,/g, '');
    } else if (s.indexOf(',') === s.lastIndexOf(',')) {
      s = s.replace(',', '.');
    } else {
      return null;
    }
  } else if (hasDot && s.indexOf('.') !== s.lastIndexOf('.')) {
    if (/^[+-]?\d{1,3}(\.\d{3})+$/.test(s)) {
      s = s.replace(/\./g, '');
    } else {
      return null;
    }
  }

  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    return null;
  }

  const parsed = Number(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractTableSlices(htmlText) {
  const slices = [];
  const tagRe = /<\/?table\b[^>]*>/gi;
  let depth = 0;
  let outerStart = -1;
  let match;

  while ((match = tagRe.exec(htmlText)) !== null) {
    const isClosing = match[0].startsWith('</');
    if (!isClosing) {
      if (depth === 0) {
        outerStart = match.index + match[0].length;
      }
      depth++;
    } else if (depth > 0) {
      depth--;
      if (depth === 0 && outerStart !== -1) {
        slices.push(htmlText.slice(outerStart, match.index));
        outerStart = -1;
      }
    }
  }

  // Fallback for unclosed <table>
  if (depth > 0 && outerStart !== -1) {
    slices.push(htmlText.slice(outerStart));
  }

  return slices;
}

/**
 * Extracts all HTML tables into a 3D array: tables -> rows -> trimmed cell strings.
 * @param {string} htmlText
 * @returns {string[][][]}
 */
export function parseHtmlTables(htmlText) {
  if (!htmlText || typeof htmlText !== 'string') return [];

  const cleaned = htmlText
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');

  const tableSlices = extractTableSlices(cleaned);
  const tables = [];

  for (const tableHtml of tableSlices) {
    const rows = [];
    const rowRe = /<tr\b[^>]*>([\s\S]*?)(?=<\/tr>|<tr\b|$)/gi;
    let rowMatch;

    while ((rowMatch = rowRe.exec(tableHtml)) !== null) {
      const rowHtml = rowMatch[1];
      const cells = [];
      const cellRe = /<t[dh]\b[^>]*>([\s\S]*?)(?=<\/t[dh]>|<t[dh]\b|$)/gi;
      let cellMatch;

      while ((cellMatch = cellRe.exec(rowHtml)) !== null) {
        const inner = cellMatch[1]
          .replace(/<br\s*\/?>/gi, ' ')
          .replace(/<[^>]*>/g, '');
        cells.push(decodeHtmlEntities(inner).trim());
      }

      if (cells.length > 0) {
        rows.push(cells);
      }
    }

    if (rows.length > 0) {
      tables.push(rows);
    }
  }

  return tables;
}

function normalizeCellLabel(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Decodes an MT5 HTML report buffer and extracts account metadata, flattened table rows,
 * and section presence flags (`hasPositionsSection`, `hasDealsSection`).
 * @param {ArrayBuffer | Uint8Array} buffer
 * @returns {{ accountMeta: { name: string | null, currency: string | null, initialDeposit: number | null, balance: number | null, totalNetProfit: number | null, profitFactor: number | null }, rows: string[][], hasPositionsSection: boolean, hasDealsSection: boolean }}
 */
export function extractMt5HtmlData(buffer) {
  const htmlText = decodeHtmlBuffer(buffer);
  const tables = parseHtmlTables(htmlText);
  const rows = tables.flat();

  const accountMeta = {
    name: null,
    currency: null,
    initialDeposit: null,
    balance: null,
    totalNetProfit: null,
    profitFactor: null,
  };

  let hasPositionsSection = false;
  let hasDealsSection = false;

  const stringMetaMap = {
    name: 'name',
    account: 'account',
    strategy: 'strategy',
    currency: 'currency',
  };
  const fallbackNameMeta = {
    account: null,
    strategy: null,
  };

  const numericMetaMap = {
    'initial deposit': 'initialDeposit',
    balance: 'balance',
    'total net profit': 'totalNetProfit',
    'profit factor': 'profitFactor',
  };

  for (const row of rows) {
    const normalizedRow = row.map(normalizeCellLabel);
    const nonEmptyCells = normalizedRow.filter(Boolean);

    if (nonEmptyCells.some((c) => c === 'positions' || c === 'open positions')) {
      hasPositionsSection = true;
    }
    if (nonEmptyCells.some((c) => c === 'deals')) {
      hasDealsSection = true;
    }

    // Skip timestamped trade/deal rows when scanning key/value account metadata
    const firstNonEmpty = nonEmptyCells[0] || '';
    if (/^\d{4}[.\-/]\d{2}[.\-/]\d{2}\b/.test(firstNonEmpty)) {
      continue;
    }

    for (let j = 0; j < row.length; j++) {
      const rawLabel = normalizedRow[j];
      if (!rawLabel) continue;
      const cleanLabel = rawLabel.replace(/:$/, '').trim();
      if (cleanLabel === 'balance' && !rawLabel.endsWith(':')) continue;

      const strKey = stringMetaMap[cleanLabel];
      const numKey = numericMetaMap[cleanLabel];
      if (!strKey && !numKey) continue;

      let value = null;
      for (let k = j + 1; k < row.length; k++) {
        const candidate = String(row[k] ?? '').replace(/\u00a0/g, ' ').trim();
        if (candidate) {
          value = candidate;
          break;
        }
      }
      if (value === null) continue;

      if (strKey === 'account' || strKey === 'strategy') {
        if (fallbackNameMeta[strKey] === null && !value.endsWith(':')) {
          fallbackNameMeta[strKey] = value;
        }
      } else if (strKey && accountMeta[strKey] === null && !value.endsWith(':')) {
        accountMeta[strKey] = value;
      } else if (numKey && accountMeta[numKey] === null) {
        const parsed = parseMt5Number(value);
        if (parsed !== null) {
          accountMeta[numKey] = parsed;
        }
      }
    }
  }

  if (accountMeta.name === null) {
    accountMeta.name = fallbackNameMeta.account ?? fallbackNameMeta.strategy;
  }

  return {
    accountMeta,
    rows,
    hasPositionsSection,
    hasDealsSection,
  };
}
