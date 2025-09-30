import 'dotenv/config';
import fs from 'fs';
import path from 'path';

const requireEnv = (key) => {
  const value = process.env[key];
  if (value === undefined || value === '') {
    throw new Error(`Missing required environment variable ${key}`);
  }
  return value;
};

const optionalEnv = (key) => {
  const value = process.env[key];
  return value === undefined || value === '' ? undefined : value;
};

const ensureObject = (value, label) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a plain object`);
  }
  return value;
};

const normalizeUrl = (rawUrl) => {
  const trimmed = rawUrl.trim().replace(/\/$/, '');
  const tryParse = (candidate) => {
    try {
      new URL(candidate);
      return candidate;
    } catch (error) {
      return null;
    }
  };

  const parsed = tryParse(trimmed);
  if (parsed) {
    return parsed;
  }

  const withHttp = tryParse(`http://${trimmed}`);
  if (withHttp) {
    return withHttp;
  }

  throw new Error(`Invalid ZABBIX_URL value '${rawUrl}'. Provide absolute URL, e.g. https://example.com/zabbix`);
};

const parseList = (value) =>
  (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

const parseBoolean = (value, fallback = false) => {
  if (value === undefined || value === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(value.toString().toLowerCase());
};

const parseStatusMode = (raw, hasHostId) => {
  const fallback = hasHostId ? 'single' : 'disabled';
  const mode = (raw ?? fallback).toLowerCase();
  const allowed = ['disabled', 'single', 'per-host'];
  if (!allowed.includes(mode)) {
    throw new Error(`ANOMALY_STATUS_MODE must be one of ${allowed.join(', ')}`);
  }
  if (mode === 'single' && !hasHostId) {
    throw new Error('ANOMALY_STATUS_HOST_ID is required when ANOMALY_STATUS_MODE=single');
  }
  return mode;
};

const parseTagList = (value) => {
  if (!value) {
    return [];
  }
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((entry) => {
      const [tag, ...rest] = entry.split(':');
      const val = rest.join(':').trim();
      if (!tag || !val) {
        throw new Error(`Invalid tag definition '${entry}'. Use TAG:VALUE format.`);
      }
      return { tag: tag.trim(), value: val };
    });
};

const toNumber = (value, fallback) => {
  const parsed = Number(value ?? fallback);
  if (Number.isNaN(parsed)) {
    throw new Error(`Expected numeric value, got '${value}'`);
  }
  return parsed;
};

const toPositiveNumber = (value, label, { allowZero = false } = {}) => {
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`${label} must be a number`);
  }
  if (allowZero ? parsed < 0 : parsed <= 0) {
    throw new Error(`${label} must be greater than ${allowZero ? 'or equal to ' : ''}0`);
  }
  return parsed;
};

const toRatio = (value, label) => {
  const parsed = Number(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`${label} must be a number`);
  }
  if (parsed <= 0 || parsed >= 1) {
    throw new Error(`${label} must be between 0 and 1 (exclusive)`);
  }
  return parsed;
};

const readJsonValue = (raw, label) => {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`${label} contains invalid JSON: ${error.message}`);
  }
};

const mergePlainObject = (target, source) => {
  if (!source) {
    return target;
  }
  const result = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      result[key] = mergePlainObject(result[key] ?? {}, value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
};

const sanitizeAutoencoderOverride = (raw, label) => {
  if (raw === undefined) {
    return undefined;
  }
  const source = ensureObject(raw, label);
  const override = {};
  if (source.encodingDim !== undefined) {
    override.encodingDim = toPositiveNumber(source.encodingDim, `${label}.encodingDim`);
  }
  if (source.epochs !== undefined) {
    override.epochs = toPositiveNumber(source.epochs, `${label}.epochs`);
  }
  if (source.batchSize !== undefined) {
    override.batchSize = toPositiveNumber(source.batchSize, `${label}.batchSize`);
  }
  if (source.learningRate !== undefined) {
    override.learningRate = toPositiveNumber(source.learningRate, `${label}.learningRate`);
  }
  return Object.keys(override).length ? override : undefined;
};

const sanitizeMlOverride = (raw, { label, allowControlFlags }) => {
  if (raw === undefined) {
    return undefined;
  }
  const source = ensureObject(raw, label);
  const override = {};
  if (source.lookbackWindow !== undefined) {
    override.lookbackWindow = toPositiveNumber(source.lookbackWindow, `${label}.lookbackWindow`);
  }
  if (source.trainSplitRatio !== undefined) {
    override.trainSplitRatio = toRatio(source.trainSplitRatio, `${label}.trainSplitRatio`);
  }
  if (source.anomalyStdFactor !== undefined) {
    override.anomalyStdFactor = toPositiveNumber(source.anomalyStdFactor, `${label}.anomalyStdFactor`);
  }
  if (source.minHistoryLength !== undefined) {
    override.minHistoryLength = toPositiveNumber(source.minHistoryLength, `${label}.minHistoryLength`);
  }
  if (source.minTrainingSamples !== undefined) {
    override.minTrainingSamples = toPositiveNumber(source.minTrainingSamples, `${label}.minTrainingSamples`);
  }
  if (source.retrainIntervalMinutes !== undefined) {
    override.retrainIntervalMinutes = toPositiveNumber(
      source.retrainIntervalMinutes,
      `${label}.retrainIntervalMinutes`,
      { allowZero: true }
    );
  }
  if (source.scalerEpsilon !== undefined) {
    override.scalerEpsilon = toPositiveNumber(source.scalerEpsilon, `${label}.scalerEpsilon`);
  }
  const autoencoder = sanitizeAutoencoderOverride(source.autoencoder, `${label}.autoencoder`);
  if (autoencoder) {
    override.autoencoder = autoencoder;
  }
  if (allowControlFlags) {
    if (source.disabled !== undefined) {
      override.disabled = Boolean(source.disabled);
    }
    if (source.skipTraining !== undefined) {
      override.skipTraining = Boolean(source.skipTraining);
    }
    if (source.skipEvaluation !== undefined) {
      override.skipEvaluation = Boolean(source.skipEvaluation);
    }
  }
  return Object.keys(override).length ? override : undefined;
};

const loadMlOverrides = () => {
  const overrides = { defaults: undefined, hosts: {}, items: {} };
  const sources = [];
  const filePath = optionalEnv('ML_OVERRIDES_PATH');
  if (filePath) {
    const absolute = path.resolve(process.cwd(), filePath);
    try {
      const content = fs.readFileSync(absolute, 'utf-8');
      sources.push({
        origin: `ML_OVERRIDES_PATH (${absolute})`,
        data: readJsonValue(content, 'ML_OVERRIDES_PATH')
      });
    } catch (error) {
      throw new Error(`Failed to read ML overrides from ${filePath}: ${error.message}`);
    }
  }
  const inline = optionalEnv('ML_OVERRIDES_JSON');
  if (inline) {
    sources.push({ origin: 'ML_OVERRIDES_JSON', data: readJsonValue(inline, 'ML_OVERRIDES_JSON') });
  }
  if (!sources.length) {
    return overrides;
  }

  for (const { origin, data } of sources) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`${origin} must define an object at the top level`);
    }
    if (data.defaults) {
      overrides.defaults = mergePlainObject(overrides.defaults ?? {}, ensureObject(data.defaults, `${origin}.defaults`));
    }
    if (data.hosts) {
      const hosts = ensureObject(data.hosts, `${origin}.hosts`);
      for (const [hostId, value] of Object.entries(hosts)) {
        overrides.hosts[hostId] = mergePlainObject(
          overrides.hosts[hostId] ?? {},
          ensureObject(value, `${origin}.hosts['${hostId}']`)
        );
      }
    }
    if (data.items) {
      const items = ensureObject(data.items, `${origin}.items`);
      for (const [itemId, value] of Object.entries(items)) {
        overrides.items[itemId] = mergePlainObject(
          overrides.items[itemId] ?? {},
          ensureObject(value, `${origin}.items['${itemId}']`)
        );
      }
    }
  }

  if (overrides.defaults) {
    overrides.defaults = sanitizeMlOverride(overrides.defaults, {
      label: 'ML overrides defaults',
      allowControlFlags: false
    });
  }

  const normalizeEntries = (entries, label) => {
    const result = {};
    for (const [key, value] of Object.entries(entries)) {
      const sanitized = sanitizeMlOverride(value, {
        label: `${label}['${key}']`,
        allowControlFlags: true
      });
      if (sanitized) {
        result[key] = sanitized;
      }
    }
    return result;
  };

  overrides.hosts = normalizeEntries(overrides.hosts, 'ML overrides hosts');
  overrides.items = normalizeEntries(overrides.items, 'ML overrides items');

  return overrides;
};

const applyMlOverride = (target, override, { allowControlFlags } = { allowControlFlags: true }) => {
  if (!override) {
    return;
  }
  if (override.lookbackWindow !== undefined) {
    target.lookbackWindow = override.lookbackWindow;
  }
  if (override.trainSplitRatio !== undefined) {
    target.trainSplitRatio = override.trainSplitRatio;
  }
  if (override.anomalyStdFactor !== undefined) {
    target.anomalyStdFactor = override.anomalyStdFactor;
  }
  if (override.minHistoryLength !== undefined) {
    target.minHistoryLength = override.minHistoryLength;
  }
  if (override.minTrainingSamples !== undefined) {
    target.minTrainingSamples = override.minTrainingSamples;
  }
  if (override.retrainIntervalMinutes !== undefined) {
    target.retrainIntervalMinutes = override.retrainIntervalMinutes;
  }
  if (override.scalerEpsilon !== undefined) {
    target.scalerEpsilon = override.scalerEpsilon;
  }
  if (override.autoencoder) {
    target.autoencoder = {
      ...target.autoencoder,
      ...override.autoencoder
    };
  }
  if (allowControlFlags) {
    if (override.disabled !== undefined) {
      target.disabled = override.disabled;
    }
    if (override.skipTraining !== undefined) {
      target.skipTraining = override.skipTraining;
    }
    if (override.skipEvaluation !== undefined) {
      target.skipEvaluation = override.skipEvaluation;
    }
  }
};

const cloneMlBase = (base) => ({
  lookbackWindow: base.lookbackWindow,
  trainSplitRatio: base.trainSplitRatio,
  minHistoryLength: base.minHistoryLength,
  minTrainingSamples: base.minTrainingSamples,
  anomalyStdFactor: base.anomalyStdFactor,
  retrainIntervalMinutes: base.retrainIntervalMinutes,
  scalerEpsilon: base.scalerEpsilon,
  autoencoder: { ...base.autoencoder }
});

const resolveMlContext = (base, overrides, ctx = {}) => {
  const resolved = cloneMlBase(base);
  resolved.appliedOverrides = [];
  if (ctx.hostId && overrides.hosts?.[ctx.hostId]) {
    applyMlOverride(resolved, overrides.hosts[ctx.hostId], { allowControlFlags: true });
    resolved.appliedOverrides.push(`host:${ctx.hostId}`);
  }
  if (ctx.itemId && overrides.items?.[ctx.itemId]) {
    applyMlOverride(resolved, overrides.items[ctx.itemId], { allowControlFlags: true });
    resolved.appliedOverrides.push(`item:${ctx.itemId}`);
  }
  return resolved;
};

const mlOverrides = loadMlOverrides();

const statusHostId = optionalEnv('ANOMALY_STATUS_HOST_ID');
const statusMode = parseStatusMode(process.env.ANOMALY_STATUS_MODE, statusHostId !== undefined);

const mlBaseConfig = {
  lookbackWindow: toPositiveNumber(process.env.ML_LOOKBACK_WINDOW ?? 12, 'ML_LOOKBACK_WINDOW'),
  trainSplitRatio: toRatio(process.env.ML_TRAIN_SPLIT_RATIO ?? 0.9, 'ML_TRAIN_SPLIT_RATIO'),
  minHistoryLength: toPositiveNumber(process.env.ML_MIN_HISTORY_LENGTH ?? 50, 'ML_MIN_HISTORY_LENGTH'),
  minTrainingSamples: toPositiveNumber(process.env.ML_MIN_TRAINING_SAMPLES ?? 30, 'ML_MIN_TRAINING_SAMPLES'),
  retrainIntervalMinutes: toPositiveNumber(
    process.env.ML_RETRAIN_INTERVAL_MINUTES ?? 0,
    'ML_RETRAIN_INTERVAL_MINUTES',
    { allowZero: true }
  ),
  scalerEpsilon: toPositiveNumber(process.env.ML_SCALER_EPSILON ?? 1e-6, 'ML_SCALER_EPSILON'),
  autoencoder: {
    encodingDim: toPositiveNumber(process.env.ML_ENCODING_DIM ?? 12, 'ML_ENCODING_DIM'),
    epochs: toPositiveNumber(process.env.ML_EPOCHS ?? 30, 'ML_EPOCHS'),
    batchSize: toPositiveNumber(process.env.ML_BATCH_SIZE ?? 64, 'ML_BATCH_SIZE'),
    learningRate: toPositiveNumber(process.env.ML_LEARNING_RATE ?? 5e-4, 'ML_LEARNING_RATE')
  },
  anomalyStdFactor: toPositiveNumber(process.env.ML_ANOMALY_STD_FACTOR ?? 4, 'ML_ANOMALY_STD_FACTOR')
};

if (mlOverrides.defaults) {
  applyMlOverride(mlBaseConfig, mlOverrides.defaults, { allowControlFlags: false });
}

const mlConfig = {
  ...mlBaseConfig,
  overrides: {
    hosts: mlOverrides.hosts,
    items: mlOverrides.items
  },
  resolveContext(ctx = {}) {
    return resolveMlContext(mlBaseConfig, this.overrides, ctx);
  },
  isItemDisabled(ctx = {}) {
    const resolved = resolveMlContext(mlBaseConfig, this.overrides, ctx);
    return Boolean(resolved.disabled);
  }
};

const itemIds = parseList(process.env.ZABBIX_ITEM_IDS);
const usernameEnv = optionalEnv('ZABBIX_USERNAME');
const legacyUserEnv = optionalEnv('ZABBIX_USER');
const username = usernameEnv ?? legacyUserEnv;
const loginField = usernameEnv ? 'username' : 'user';
const password = optionalEnv('ZABBIX_PASSWORD');
const apiToken = optionalEnv('ZABBIX_API_TOKEN');

if (!apiToken) {
  if (!username) {
    throw new Error('Provide ZABBIX_USERNAME (или ZABBIX_USER) когда ZABBIX_API_TOKEN не задан');
  }
  if (!password) {
    throw new Error('Provide ZABBIX_PASSWORD когда ZABBIX_API_TOKEN не задан');
  }
}

export const config = {
  zabbix: {
    url: normalizeUrl(requireEnv('ZABBIX_URL')),
    username,
    loginField,
    password,
    apiToken,
    apiTimeoutMs: toNumber(process.env.ZABBIX_TIMEOUT_MS, 15000),
    itemIds,
    autoDiscoverItems: itemIds.length === 0,
    hostIds: parseList(process.env.ZABBIX_HOST_IDS),
    hostGroupIds: parseList(process.env.ZABBIX_HOST_GROUP_IDS),
    historyWindowHours: toNumber(process.env.ZABBIX_HISTORY_HOURS, 48),
    pollIntervalSeconds: toNumber(process.env.ZABBIX_POLL_INTERVAL_SECONDS, 180)
  },
  ml: mlConfig,
  storage: {
    modelDir: path.resolve(process.cwd(), process.env.MODEL_STORAGE_DIR ?? './models')
  },
  reporting: {
    windowMinutes: toNumber(process.env.ANOMALY_REPORT_WINDOW_MINUTES, 15)
  },
  alerts: {
    createProblems: parseBoolean(process.env.ANOMALY_CREATE_PROBLEMS, true),
    severity: toNumber(process.env.ANOMALY_PROBLEM_SEVERITY, 3),
    manualClose: parseBoolean(process.env.ANOMALY_PROBLEM_MANUAL_CLOSE, true),
    nameTemplate:
      process.env.ANOMALY_PROBLEM_NAME ?? 'Anomaly detected on {host}: {item}',
    messageTemplate:
      process.env.ANOMALY_PROBLEM_MESSAGE ??
      'Anomaly detected at {timestamp} value={value} error={error}',
    tags: parseTagList(process.env.ANOMALY_PROBLEM_TAGS),
    methodPreference: parseList(process.env.ANOMALY_ALERT_METHODS)
  },
  statusBoard: {
    hostId: statusHostId,
    mode: statusMode,
    itemName: process.env.ANOMALY_STATUS_ITEM_NAME ?? 'Anomaly detector',
    itemKey: process.env.ANOMALY_STATUS_ITEM_KEY ?? 'ml.anomaly.status',
    initialValue: process.env.ANOMALY_STATUS_INITIAL_VALUE ?? '0',
    createTrigger: parseBoolean(process.env.ANOMALY_STATUS_TRIGGER_ENABLED, true),
    triggerName: process.env.ANOMALY_STATUS_TRIGGER_NAME ?? 'Anomaly detector alert',
    triggerSeverity: toNumber(process.env.ANOMALY_STATUS_TRIGGER_SEVERITY, 3)
  }
};

if (config.alerts.severity < 0 || config.alerts.severity > 5) {
  throw new Error('ANOMALY_PROBLEM_SEVERITY must be between 0 and 5');
}

if (config.statusBoard.triggerSeverity < 0 || config.statusBoard.triggerSeverity > 5) {
  throw new Error('ANOMALY_STATUS_TRIGGER_SEVERITY must be between 0 and 5');
}
