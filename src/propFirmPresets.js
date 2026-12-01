import { DEFAULT_PROP_FIRM_RULES } from './propFirmCore.js';

export const PRESETS_STORAGE_KEY = 'cuan_propfirm_presets_v1';
export const ACTIVE_RULES_STORAGE_KEY = 'cuan_propfirm_active_v1';

const VALID_OVERALL_DD_MODES = new Set(['static', 'eod_trailing', 'intraday_trailing']);
const VALID_DAILY_DD_BASES = new Set(['initial_balance', 'prev_day_balance']);

function resolveStorage(storage) {
  if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    return storage;
  }
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    return globalThis.localStorage;
  }
  return null;
}

function toFiniteNumber(value, fallback, min = 0) {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    String(value).trim() === ''
  ) {
    return fallback;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, num);
}

export function normalizePropFirmRules(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const merged = { ...DEFAULT_PROP_FIRM_RULES, ...source };

  const profitSplitPct = Math.min(
    100,
    toFiniteNumber(merged.profitSplitPct, DEFAULT_PROP_FIRM_RULES.profitSplitPct, 0)
  );

  return {
    name:
      typeof merged.name === 'string' && merged.name.trim()
        ? merged.name.trim()
        : DEFAULT_PROP_FIRM_RULES.name,
    accountSize: toFiniteNumber(merged.accountSize, DEFAULT_PROP_FIRM_RULES.accountSize, 100),
    steps: typeof merged.steps !== 'boolean' && Number(merged.steps) === 1 ? 1 : 2,
    phase1TargetPct: toFiniteNumber(merged.phase1TargetPct, DEFAULT_PROP_FIRM_RULES.phase1TargetPct, 0.1),
    phase2TargetPct: toFiniteNumber(merged.phase2TargetPct, DEFAULT_PROP_FIRM_RULES.phase2TargetPct, 0.1),
    overallDdPct: toFiniteNumber(merged.overallDdPct, DEFAULT_PROP_FIRM_RULES.overallDdPct, 0.1),
    overallDdMode: VALID_OVERALL_DD_MODES.has(merged.overallDdMode)
      ? merged.overallDdMode
      : DEFAULT_PROP_FIRM_RULES.overallDdMode,
    trailStopAtInitial: Boolean(merged.trailStopAtInitial),
    dailyDdPct: toFiniteNumber(merged.dailyDdPct, DEFAULT_PROP_FIRM_RULES.dailyDdPct, 0.1),
    dailyDdBasis: VALID_DAILY_DD_BASES.has(merged.dailyDdBasis)
      ? merged.dailyDdBasis
      : DEFAULT_PROP_FIRM_RULES.dailyDdBasis,
    minTradingDays: Math.floor(toFiniteNumber(merged.minTradingDays, DEFAULT_PROP_FIRM_RULES.minTradingDays, 0)),
    maxTradingDays: Math.floor(toFiniteNumber(merged.maxTradingDays, DEFAULT_PROP_FIRM_RULES.maxTradingDays, 0)),
    consistencyPct: Math.min(100, toFiniteNumber(merged.consistencyPct, DEFAULT_PROP_FIRM_RULES.consistencyPct, 0)),
    challengeFee: toFiniteNumber(merged.challengeFee, DEFAULT_PROP_FIRM_RULES.challengeFee, 0),
    refundFeeOnPass: Boolean(merged.refundFeeOnPass),
    firstPayoutTargetPct: toFiniteNumber(
      merged.firstPayoutTargetPct,
      DEFAULT_PROP_FIRM_RULES.firstPayoutTargetPct,
      0.1
    ),
    profitSplitPct,
  };
}

function generatePresetId() {
  return `preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeJson(storage, key, value) {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota or security errors in restricted environments
  }
}

export function loadPropFirmPresets(storage) {
  const store = resolveStorage(storage);
  if (!store) return [];
  try {
    const raw = store.getItem(PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => item && typeof item === 'object' && item.id)
      .map((item) => {
        const name =
          typeof item.name === 'string' && item.name.trim()
            ? item.name.trim()
            : item.rules?.name || 'Untitled Preset';
        return {
          id: String(item.id),
          name,
          rules: normalizePropFirmRules({ ...(item.rules || {}), name }),
          updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : new Date().toISOString(),
        };
      });
  } catch {
    return [];
  }
}

export function savePropFirmPreset(storage, name, rules, id) {
  const presets = loadPropFirmPresets(storage);
  const cleanName =
    typeof name === 'string' && name.trim()
      ? name.trim()
      : rules?.name?.trim() || 'Untitled Preset';
  const normalizedRules = normalizePropFirmRules({ ...(rules || {}), name: cleanName });
  const now = new Date().toISOString();

  const targetId = id ? String(id) : null;
  const existingIndex = targetId ? presets.findIndex((p) => p.id === targetId) : -1;

  let nextPresets;
  if (existingIndex >= 0) {
    nextPresets = presets.map((p, idx) =>
      idx === existingIndex
        ? { id: targetId, name: cleanName, rules: normalizedRules, updatedAt: now }
        : p
    );
  } else {
    const newId = targetId || generatePresetId();
    nextPresets = [
      ...presets,
      { id: newId, name: cleanName, rules: normalizedRules, updatedAt: now },
    ];
  }

  writeJson(storage, PRESETS_STORAGE_KEY, nextPresets);
  return nextPresets;
}

export function deletePropFirmPreset(storage, id) {
  const targetId = String(id ?? '');
  const presets = loadPropFirmPresets(storage);
  const nextPresets = presets.filter((p) => p.id !== targetId);
  writeJson(storage, PRESETS_STORAGE_KEY, nextPresets);
  return nextPresets;
}

export function loadActiveRules(storage) {
  const store = resolveStorage(storage);
  if (!store) return { ...DEFAULT_PROP_FIRM_RULES };
  try {
    const raw = store.getItem(ACTIVE_RULES_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PROP_FIRM_RULES };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_PROP_FIRM_RULES };
    }
    return normalizePropFirmRules(parsed);
  } catch {
    return { ...DEFAULT_PROP_FIRM_RULES };
  }
}

export function saveActiveRules(storage, rules) {
  const normalized = normalizePropFirmRules(rules);
  writeJson(storage, ACTIVE_RULES_STORAGE_KEY, normalized);
  return normalized;
}
