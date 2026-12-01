import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESETS_STORAGE_KEY,
  ACTIVE_RULES_STORAGE_KEY,
  normalizePropFirmRules,
  loadPropFirmPresets,
  savePropFirmPreset,
  deletePropFirmPreset,
  loadActiveRules,
  saveActiveRules,
} from '../src/propFirmPresets.js';
import { DEFAULT_PROP_FIRM_RULES } from '../src/propFirmCore.js';

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

test('loadPropFirmPresets handles empty storage and corrupted JSON gracefully without throwing', () => {
  assert.equal(PRESETS_STORAGE_KEY, 'cuan_propfirm_presets_v1');
  assert.equal(ACTIVE_RULES_STORAGE_KEY, 'cuan_propfirm_active_v1');

  const emptyStorage = createMemoryStorage();
  assert.deepEqual(loadPropFirmPresets(emptyStorage), []);

  const corruptStorage = createMemoryStorage({
    [PRESETS_STORAGE_KEY]: '{not-valid-json',
  });
  assert.deepEqual(loadPropFirmPresets(corruptStorage), []);

  const nonArrayStorage = createMemoryStorage({
    [PRESETS_STORAGE_KEY]: JSON.stringify({ foo: 'bar' }),
  });
  assert.deepEqual(loadPropFirmPresets(nonArrayStorage), []);
});

test('savePropFirmPreset creates and updates presets, merges missing fields with defaults, and deletePropFirmPreset removes by id', () => {
  const storage = createMemoryStorage();

  const afterCreate = savePropFirmPreset(storage, 'FTMO 100k', {
    accountSize: 100000,
    phase1TargetPct: 10,
    dailyDdPct: 5,
  });

  assert.equal(afterCreate.length, 1);
  const created = afterCreate[0];
  assert.ok(created.id);
  assert.equal(created.name, 'FTMO 100k');
  assert.equal(created.rules.accountSize, 100000);
  assert.equal(created.rules.phase1TargetPct, 10);
  assert.equal(created.rules.phase2TargetPct, DEFAULT_PROP_FIRM_RULES.phase2TargetPct);
  assert.equal(created.rules.overallDdMode, DEFAULT_PROP_FIRM_RULES.overallDdMode);
  assert.equal(created.rules.profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct);

  const reloaded = loadPropFirmPresets(storage);
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].id, created.id);

  // Update existing preset by id
  const afterUpdate = savePropFirmPreset(
    storage,
    'FTMO 100k Swing',
    { accountSize: 200000, phase1TargetPct: 8 },
    created.id
  );
  assert.equal(afterUpdate.length, 1);
  assert.equal(afterUpdate[0].id, created.id);
  assert.equal(afterUpdate[0].name, 'FTMO 100k Swing');
  assert.equal(afterUpdate[0].rules.accountSize, 200000);
  assert.equal(afterUpdate[0].rules.phase1TargetPct, 8);

  // Add second preset and delete first by id
  const afterSecond = savePropFirmPreset(storage, '5ers 1-Step', {
    steps: 1,
    accountSize: 60000,
    overallDdMode: 'eod_trailing',
  });
  assert.equal(afterSecond.length, 2);

  const afterDelete = deletePropFirmPreset(storage, created.id);
  assert.equal(afterDelete.length, 1);
  assert.equal(afterDelete[0].name, '5ers 1-Step');
  assert.equal(loadPropFirmPresets(storage).length, 1);
});

test('saveActiveRules and loadActiveRules persist draft rules under cuan_propfirm_active_v1 and tolerate corrupted storage', () => {
  const emptyStorage = createMemoryStorage();
  assert.deepEqual(loadActiveRules(emptyStorage), DEFAULT_PROP_FIRM_RULES);

  const corruptStorage = createMemoryStorage({
    [ACTIVE_RULES_STORAGE_KEY]: '<<<invalid>>>',
  });
  assert.deepEqual(loadActiveRules(corruptStorage), DEFAULT_PROP_FIRM_RULES);

  const storage = createMemoryStorage();
  const saved = saveActiveRules(storage, {
    name: 'My Custom Rules',
    accountSize: 50000,
    steps: 1,
    overallDdMode: 'intraday_trailing',
    trailStopAtInitial: true,
    consistencyPct: 30,
  });

  assert.equal(saved.accountSize, 50000);
  assert.equal(saved.steps, 1);
  assert.equal(saved.overallDdMode, 'intraday_trailing');
  assert.equal(saved.trailStopAtInitial, true);
  assert.equal(saved.consistencyPct, 30);
  assert.equal(saved.dailyDdPct, DEFAULT_PROP_FIRM_RULES.dailyDdPct);

  const raw = JSON.parse(storage.getItem(ACTIVE_RULES_STORAGE_KEY));
  assert.equal(raw.accountSize, 50000);
  assert.deepEqual(loadActiveRules(storage), saved);
});

test('normalizePropFirmRules and saveActiveRules fall back to defaults on blank, null, or boolean numeric inputs while preserving explicit 0', () => {
  const storage = createMemoryStorage();
  const normalized = saveActiveRules(storage, {
    accountSize: '',
    steps: true,
    phase1TargetPct: '   ',
    phase2TargetPct: null,
    overallDdPct: false,
    dailyDdPct: undefined,
    minTradingDays: '',
    maxTradingDays: null,
    consistencyPct: false,
    challengeFee: '',
    firstPayoutTargetPct: ' ',
    profitSplitPct: '',
  });

  assert.equal(normalized.accountSize, DEFAULT_PROP_FIRM_RULES.accountSize);
  assert.equal(normalized.steps, DEFAULT_PROP_FIRM_RULES.steps);
  assert.equal(normalized.phase1TargetPct, DEFAULT_PROP_FIRM_RULES.phase1TargetPct);
  assert.equal(normalized.phase2TargetPct, DEFAULT_PROP_FIRM_RULES.phase2TargetPct);
  assert.equal(normalized.overallDdPct, DEFAULT_PROP_FIRM_RULES.overallDdPct);
  assert.equal(normalized.dailyDdPct, DEFAULT_PROP_FIRM_RULES.dailyDdPct);
  assert.equal(normalized.minTradingDays, DEFAULT_PROP_FIRM_RULES.minTradingDays);
  assert.equal(normalized.maxTradingDays, DEFAULT_PROP_FIRM_RULES.maxTradingDays);
  assert.equal(normalized.consistencyPct, DEFAULT_PROP_FIRM_RULES.consistencyPct);
  assert.equal(normalized.challengeFee, DEFAULT_PROP_FIRM_RULES.challengeFee);
  assert.equal(normalized.firstPayoutTargetPct, DEFAULT_PROP_FIRM_RULES.firstPayoutTargetPct);
  assert.equal(normalized.profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct);

  assert.equal(normalizePropFirmRules({ profitSplitPct: null }).profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct);
  assert.equal(normalizePropFirmRules({ profitSplitPct: false }).profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct);
  assert.equal(normalizePropFirmRules({ profitSplitPct: true }).profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct);

  // Explicit 0 must still be respected where 0 is valid
  const zeroAllowed = normalizePropFirmRules({
    minTradingDays: 0,
    maxTradingDays: '0',
    consistencyPct: 0,
    challengeFee: 0,
    profitSplitPct: 0,
  });
  assert.equal(zeroAllowed.minTradingDays, 0);
  assert.equal(zeroAllowed.maxTradingDays, 0);
  assert.equal(zeroAllowed.consistencyPct, 0);
  assert.equal(zeroAllowed.challengeFee, 0);
  assert.equal(zeroAllowed.profitSplitPct, 0);
});
