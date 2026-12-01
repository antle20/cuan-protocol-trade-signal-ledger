import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeHtmlBuffer, parseMt5Number, parseHtmlTables, extractMt5HtmlData } from '../src/mt5HtmlParser.js';

function encodeUtf16LeWithBom(str) {
  const buf = new ArrayBuffer(2 + str.length * 2);
  const view = new Uint8Array(buf);
  view[0] = 0xff;
  view[1] = 0xfe;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    view[2 + i * 2] = code & 0xff;
    view[2 + i * 2 + 1] = code >> 8;
  }
  return buf;
}

function encodeUtf16LeNoBom(str) {
  const buf = new ArrayBuffer(str.length * 2);
  const view = new Uint8Array(buf);
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    view[i * 2] = code & 0xff;
    view[i * 2 + 1] = code >> 8;
  }
  return buf;
}

function encodeUtf16BeWithBom(str) {
  const buf = new ArrayBuffer(2 + str.length * 2);
  const view = new Uint8Array(buf);
  view[0] = 0xfe;
  view[1] = 0xff;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    view[2 + i * 2] = code >> 8;
    view[2 + i * 2 + 1] = code & 0xff;
  }
  return buf;
}

function encodeUtf8WithBom(str) {
  const encoded = new TextEncoder().encode(str);
  const buf = new Uint8Array(3 + encoded.length);
  buf[0] = 0xef;
  buf[1] = 0xbb;
  buf[2] = 0xbf;
  buf.set(encoded, 3);
  return buf.buffer;
}

test('decodeHtmlBuffer decodes UTF-16LE BOM MT5 HTML reports', () => {
  const html = '<html><body><table><tr><td>Initial Deposit:</td><td>100 000.00</td></tr></table></body></html>';
  const decoded = decodeHtmlBuffer(encodeUtf16LeWithBom(html));
  assert.match(decoded, /Initial Deposit:/);
  assert.match(decoded, /100 000\.00/);
});

test('decodeHtmlBuffer decodes UTF-16BE BOM, UTF-8 BOM, and BOM-less UTF-16/meta charset fallback', () => {
  const html = '<html><head><meta charset="utf-16"></head><body><table><tr><td>Balance:</td><td>50 000.00</td></tr></table></body></html>';
  assert.match(decodeHtmlBuffer(encodeUtf16BeWithBom(html)), /Balance:/);
  assert.match(decodeHtmlBuffer(encodeUtf8WithBom(html)), /50 000\.00/);
  assert.match(decodeHtmlBuffer(encodeUtf16LeNoBom(html)), /50 000\.00/);

  const plainUtf8 = new TextEncoder().encode('<html><body><table><tr><td>Currency:</td><td>EUR</td></tr></table></body></html>').buffer;
  assert.match(decodeHtmlBuffer(plainUtf8), /EUR/);
});

test('parseMt5Number handles space separators, nbsp, unicode minus, and comma/dot decimals', () => {
  assert.equal(parseMt5Number('1 234.56'), 1234.56);
  assert.equal(parseMt5Number('−450.20'), -450.2);
  assert.equal(parseMt5Number('1\u00a0500.00'), 1500);
  assert.equal(parseMt5Number('1,234.56'), 1234.56);
  assert.equal(parseMt5Number('1.234,56'), 1234.56);
  assert.equal(parseMt5Number('1 234,56'), 1234.56);
  assert.equal(parseMt5Number('1,234'), 1234);
  assert.equal(parseMt5Number(42.5), 42.5);
  assert.equal(parseMt5Number(''), null);
  assert.equal(parseMt5Number(null), null);
  assert.equal(parseMt5Number('N/A'), null);
});

test('parseHtmlTables parses tables, strips inner tags, and decodes HTML entities', () => {
  const html = `
    <html><body>
      <table border="1" cellspacing="0">
        <tr align="center">
          <th>Time</th><th>Comment &amp; Note</th><th>Value</th>
        </tr>
        <tr bgcolor="#FFFFFF">
          <td><span>2026.01.05</span></td>
          <td>&lt;EA&gt;&nbsp;&quot;Alpha&quot;&#32;&#x2212;10</td>
          <td><b>1&nbsp;250.00</b></td>
        </tr>
      </table>
    </body></html>`;
  const tables = parseHtmlTables(html);
  assert.equal(tables.length, 1);
  assert.equal(tables[0].length, 2);
  assert.deepEqual(tables[0][0], ['Time', 'Comment & Note', 'Value']);
  assert.equal(tables[0][1][0], '2026.01.05');
  assert.equal(tables[0][1][1], '<EA>\u00a0"Alpha" −10');
  assert.equal(tables[0][1][2], '1\u00a0250.00');
});

test('extractMt5HtmlData extracts accountMeta and rows from UTF-16LE MT5 report', () => {
  const html = `
    <html><body><table>
      <tr><td>Name:</td><td>Test Trader</td><td>Currency:</td><td>USD</td></tr>
      <tr><td>Initial Deposit:</td><td>100 000.00</td><td>Total Net Profit:</td><td>2 500.50</td></tr>
      <tr><td>Balance:</td><td>102 500.50</td><td>Profit Factor:</td><td>1.85</td></tr>
      <tr><th colspan="13">Positions</th></tr>
      <tr><td>Time</td><td>Position</td><td>Symbol</td><td>Type</td><td>Volume</td><td>Price</td><td>S / L</td><td>T / P</td><td>Time</td><td>Price</td><td>Commission</td><td>Swap</td><td>Profit</td></tr>
      <tr><td>2026.01.05 10:00:00</td><td>101</td><td>XAUUSD</td><td>buy</td><td>1.00</td><td>2650.00</td><td>2640.00</td><td>2670.00</td><td>2026.01.05 12:30:00</td><td>2660.00</td><td>-7.00</td><td>0.00</td><td>1 000.00</td></tr>
    </table></body></html>`;
  const result = extractMt5HtmlData(encodeUtf16LeWithBom(html));
  assert.equal(result.hasPositionsSection, true);
  assert.equal(result.hasDealsSection, false);
  assert.equal(result.accountMeta.name, 'Test Trader');
  assert.equal(result.accountMeta.currency, 'USD');
  assert.equal(result.accountMeta.initialDeposit, 100000);
  assert.equal(result.accountMeta.balance, 102500.5);
  assert.equal(result.accountMeta.totalNetProfit, 2500.5);
  assert.equal(result.accountMeta.profitFactor, 1.85);
  assert.ok(result.rows.some((r) => r.includes('XAUUSD') && r.includes('1 000.00')));
});

test('extractMt5HtmlData detects Deals section independently and ignores Deals balance rows for accountMeta', () => {
  const html = `
    <html><body><table>
      <tr><th colspan="13"><b>Deals</b></th></tr>
      <tr><td>Time</td><td>Deal</td><td>Symbol</td><td>Type</td><td>Direction</td><td>Volume</td><td>Price</td><td>Order</td><td>Commission</td><td>Swap</td><td>Profit</td><td>Balance</td><td>Comment</td></tr>
      <tr><td>2026.01.01 00:00:00</td><td>1</td><td></td><td>balance</td><td></td><td></td><td></td><td></td><td>0.00</td><td>0.00</td><td>100 000.00</td><td>100 000.00</td><td>Initial deposit</td></tr>
      <tr><td>2026.01.06 08:00:00</td><td>201</td><td>EURUSD</td><td>buy</td><td>in</td><td>0.50</td><td>1.10000</td><td>301</td><td>-1.75</td><td>0.00</td><td>0.00</td><td>100 000.00</td><td></td></tr>
      <tr><td>Balance:</td><td>102 500.00</td></tr>
    </table></body></html>`;
  const result = extractMt5HtmlData(new TextEncoder().encode(html).buffer);
  assert.equal(result.hasPositionsSection, false);
  assert.equal(result.hasDealsSection, true);
  assert.equal(result.accountMeta.balance, 102500);
  assert.ok(result.rows.some((r) => r.includes('EURUSD') && r.includes('in')));
});

test('decodeHtmlBuffer supports DataView, Uint16Array, and Uint8Array subarray with non-zero byteOffset', () => {
  const html = '<html><body><table><tr><td>Currency:</td><td>JPY</td></tr></table></body></html>';
  const encoded = new TextEncoder().encode(html);
  // Make even length for Uint16Array test
  const padded = new Uint8Array(8 + encoded.length + (encoded.length % 2));
  padded.fill(0x20); // space padding
  padded.set(encoded, 4);
  const sub = padded.subarray(4, 4 + encoded.length);

  assert.match(decodeHtmlBuffer(sub), /JPY/);
  assert.match(decodeHtmlBuffer(new DataView(padded.buffer, 4, encoded.length)), /JPY/);

  const u16Buf = new ArrayBuffer(8 + encoded.length + (encoded.length % 2));
  new Uint8Array(u16Buf, 4, encoded.length).set(encoded);
  const u16View = new Uint16Array(u16Buf, 4, Math.ceil(encoded.length / 2));
  assert.match(decodeHtmlBuffer(u16View), /JPY/);
});

test('extractMt5HtmlData falls back to Account and Strategy metadata with priority name > account > strategy', () => {
  const strategyOnly = '<table><tr><td>Strategy:</td><td>AlphaBot</td><td>Currency:</td><td>USD</td></tr></table>';
  assert.equal(extractMt5HtmlData(new TextEncoder().encode(strategyOnly)).accountMeta.name, 'AlphaBot');

  const strategyThenAccount =
    '<table><tr><td>Strategy:</td><td>AlphaBot</td></tr><tr><td>Account:</td><td>123456 (Demo)</td></tr></table>';
  assert.equal(
    extractMt5HtmlData(new TextEncoder().encode(strategyThenAccount)).accountMeta.name,
    '123456 (Demo)'
  );

  const accountThenName =
    '<table><tr><td>Account:</td><td>123456 (Demo)</td></tr><tr><td>Name:</td><td>Master Trader</td></tr></table>';
  assert.equal(
    extractMt5HtmlData(new TextEncoder().encode(accountThenName)).accountMeta.name,
    'Master Trader'
  );
});
