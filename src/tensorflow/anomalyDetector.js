import * as tf from '@tensorflow/tfjs-node';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { modelRepository } from '../storage/modelRepository.js';

const LOOKBACK_WINDOW_DEFAULT = config.ml.lookbackWindow ?? 5;

class StandardScaler {
  constructor(epsilon = 1e-6) {
    this.mean = null;
    this.std = null;
    this.epsilon = epsilon;
  }

  setEpsilon(epsilon) {
    this.epsilon = epsilon;
  }

  fit(tensor) {
    this.dispose();
    this.mean = tensor.mean(0);
    const variance = tensor.sub(this.mean).square().mean(0);
    this.std = variance.sqrt().add(this.epsilon);
  }

  transform(tensor) {
    if (!this.mean || !this.std) {
      throw new Error('Scaler not fitted');
    }
    return tensor.sub(this.mean).div(this.std);
  }

  toJSON() {
    if (!this.mean || !this.std) {
      throw new Error('Scaler not fitted');
    }
    return {
      mean: this.mean.arraySync(),
      std: this.std.arraySync(),
      epsilon: this.epsilon
    };
  }

  fromJSON(data) {
    if (!data?.mean || !data?.std) {
      throw new Error('Scaler metadata missing mean/std');
    }
    this.dispose();
    this.mean = tf.tensor(data.mean);
    this.std = tf.tensor(data.std);
    if (data.epsilon !== undefined) {
      this.epsilon = data.epsilon;
    }
  }

  dispose() {
    if (this.mean) {
      this.mean.dispose();
      this.mean = null;
    }
    if (this.std) {
      this.std.dispose();
      this.std = null;
    }
  }
}

const createFeatureTensor = (series, lookback) => {
  if (series.length <= lookback) {
    throw new Error('Not enough datapoints to build features');
  }
  const features = [];
  for (let i = lookback; i < series.length; i++) {
    const window = series.slice(i - lookback, i);
    const values = window.map((row) => row.value);
    const current = series[i].value;
    const mean = values.reduce((sum, val) => sum + val, 0) / values.length;
    const variance = values.reduce((sum, val) => sum + (val - mean) ** 2, 0) / values.length;
    const std = Math.sqrt(variance);
    const diff = current - values[values.length - 1];
    const minVal = Math.min(...values);
    const maxVal = Math.max(...values);
    features.push({
      timestamp: series[i].clock,
      featureVector: [current, mean, std, diff, minVal, maxVal]
    });
  }
  const xs = tf.tensor2d(features.map((row) => row.featureVector));
  return { xs, metadata: features };
};

const buildAutoencoder = (inputDim, autoencoderConfig) => {
  const model = tf.sequential();
  model.add(
    tf.layers.dense({ inputShape: [inputDim], units: inputDim * 2, activation: 'relu' })
  );
  model.add(tf.layers.dense({ units: autoencoderConfig.encodingDim, activation: 'relu' }));
  model.add(tf.layers.dense({ units: inputDim, activation: 'relu' }));
  model.compile({
    optimizer: tf.train.adam(autoencoderConfig.learningRate),
    loss: 'meanSquaredError'
  });
  return model;
};

const snapshotParams = (params, flags, overrides) => ({
  lookbackWindow: params.lookbackWindow,
  trainSplitRatio: params.trainSplitRatio,
  minHistoryLength: params.minHistoryLength,
  minTrainingSamples: params.minTrainingSamples,
  anomalyStdFactor: params.anomalyStdFactor,
  retrainIntervalMinutes: params.retrainIntervalMinutes,
  scalerEpsilon: params.scalerEpsilon,
  autoencoder: { ...params.autoencoder },
  appliedOverrides: [...(overrides ?? [])],
  flags: {
    disabled: Boolean(flags.disabled),
    skipTraining: Boolean(flags.skipTraining),
    skipEvaluation: Boolean(flags.skipEvaluation)
  }
});

export class AnomalyDetector {
  constructor(context = {}) {
    this.itemId = context.itemId ?? null;
    this.hostId = context.hostId ?? null;
    this.scaler = new StandardScaler(config.ml.scalerEpsilon);
    this.model = null;
    this.threshold = null;
    this.lookback = LOOKBACK_WINDOW_DEFAULT;
    this.featureDim = null;
    this.samplesSeen = 0;
    this.lastTrainedAt = null;
    this.params = null;
    this.flags = { disabled: false, skipTraining: false, skipEvaluation: false };
    this.paramsSnapshot = null;
    this.lastAppliedOverrides = [];
    this.refreshParams(context);
  }

  getContext() {
    return { itemId: this.itemId, hostId: this.hostId };
  }

  refreshParams(context = {}) {
    if (context.itemId !== undefined) {
      this.itemId = context.itemId;
    }
    if (context.hostId !== undefined) {
      this.hostId = context.hostId;
    }
    this.params = config.ml.resolveContext({ itemId: this.itemId, hostId: this.hostId });
    this.flags = {
      disabled: Boolean(this.params.disabled),
      skipTraining: Boolean(this.params.skipTraining),
      skipEvaluation: Boolean(this.params.skipEvaluation)
    };
    this.scaler.setEpsilon(this.params.scalerEpsilon);
    return this.params;
  }

  setContext(context = {}) {
    this.refreshParams(context);
    return this;
  }

  async train(series, context) {
    const params = this.refreshParams(context);
    if (this.flags.disabled || this.flags.skipTraining) {
      throw new Error('Training skipped due to configuration flags');
    }
    if (series.length < params.minHistoryLength) {
      throw new Error(
        `Not enough datapoints to train (requires ${params.minHistoryLength}, got ${series.length})`
      );
    }

    this.lookback = params.lookbackWindow;
    const { xs, metadata } = createFeatureTensor(series, this.lookback);
    if (metadata.length < params.minTrainingSamples) {
      xs.dispose();
      throw new Error(
        `Not enough feature windows to train (requires ${params.minTrainingSamples}, got ${metadata.length})`
      );
    }

    this.scaler.setEpsilon(params.scalerEpsilon);
    this.scaler.fit(xs);
    const normalized = this.scaler.transform(xs);

    const totalSamples = normalized.shape[0];
    const trainSize = Math.max(1, Math.floor(totalSamples * params.trainSplitRatio));
    const trainXs = normalized.slice([0, 0], [trainSize, normalized.shape[1]]);
    const valCount = totalSamples - trainSize;
    const valXs = valCount > 0 ? normalized.slice([trainSize, 0], [valCount, normalized.shape[1]]) : null;

    this.model?.dispose();
    this.model = buildAutoencoder(normalized.shape[1], params.autoencoder);
    this.lastAppliedOverrides = params.appliedOverrides ?? [];
    const overridesNote = this.lastAppliedOverrides.length
      ? ` (overrides: ${this.lastAppliedOverrides.join(', ')})`
      : '';
    logger.info('Training autoencoder with %d samples%s', trainSize, overridesNote);

    await this.model.fit(trainXs, trainXs, {
      epochs: params.autoencoder.epochs,
      batchSize: params.autoencoder.batchSize,
      shuffle: true,
      validationData: valXs ? [valXs, valXs] : null,
      verbose: 0,
      callbacks: {
        onEpochEnd: (epoch, logs) => {
          logger.debug(
            'Epoch %d - loss: %s val_loss: %s',
            epoch + 1,
            logs.loss?.toFixed(4),
            logs.val_loss?.toFixed(4)
          );
        }
      }
    });

    const reconstructions = this.model.predict(normalized);
    const errors = normalized.sub(reconstructions).square().mean(1);
    const errorMean = errors.mean().arraySync();
    const errorStd = errors.sub(errorMean).square().mean().sqrt().arraySync();
    this.threshold = errorMean + params.anomalyStdFactor * errorStd;
    this.featureDim = normalized.shape[1];
    this.samplesSeen = totalSamples;
    this.lastTrainedAt = new Date();
    this.paramsSnapshot = snapshotParams(params, this.flags, this.lastAppliedOverrides);

    logger.info('Computed anomaly threshold: %s', this.threshold.toFixed(6));

    tf.dispose([xs, normalized, trainXs, valXs, reconstructions, errors].filter(Boolean));
    return metadata;
  }

  evaluate(series, context) {
    this.refreshParams(context);
    if (this.flags.disabled || this.flags.skipEvaluation) {
      logger.debug(
        'Evaluation skipped for item %s due to configuration flags',
        this.itemId ?? 'unknown'
      );
      return [];
    }
    if (!this.isReady()) {
      throw new Error('Model not trained');
    }
    const { xs, metadata } = createFeatureTensor(series, this.lookback);
    const normalized = this.scaler.transform(xs);
    const reconstructions = this.model.predict(normalized);
    const errors = normalized.sub(reconstructions).square().mean(1);
    const errorValues = errors.arraySync();

    const anomalies = metadata
      .map((entry, index) => ({
        timestamp: entry.timestamp,
        error: errorValues[index],
        featureVector: entry.featureVector
      }))
      .filter((row) => row.error > this.threshold);

    tf.dispose([xs, normalized, reconstructions, errors]);
    return anomalies;
  }

  isReady() {
    return Boolean(this.model && this.threshold !== null && this.scaler.mean && this.scaler.std);
  }

  async save(itemId) {
    if (!this.isReady()) {
      throw new Error('Cannot persist detector before training');
    }
    const targetItemId = itemId ?? this.itemId;
    if (!targetItemId) {
      throw new Error('Cannot persist detector: itemId is not defined');
    }
    await modelRepository.prepareItemDir(targetItemId);
    await this.model.save(modelRepository.getModelUri(targetItemId));
    const metadata = {
      threshold: this.threshold,
      featureDim: this.featureDim,
      lookback: this.lookback,
      samplesSeen: this.samplesSeen,
      lastTrainedAt: this.lastTrainedAt?.toISOString() ?? null,
      scaler: this.scaler.toJSON(),
      paramsSnapshot: this.paramsSnapshot,
      appliedOverrides: this.lastAppliedOverrides,
      context: this.getContext()
    };
    await modelRepository.writeMetadata(targetItemId, metadata);
  }

  static async load(itemId, context = {}) {
    const metadata = await modelRepository.readMetadata(itemId);
    if (!metadata) {
      return null;
    }
    const detector = new AnomalyDetector({
      itemId,
      hostId: metadata.context?.hostId ?? context.hostId
    });
    detector.lookback =
      metadata.lookback ??
      metadata.paramsSnapshot?.lookbackWindow ??
      detector.lookback;
    detector.threshold = metadata.threshold;
    detector.featureDim = metadata.featureDim;
    detector.samplesSeen = metadata.samplesSeen ?? 0;
    detector.lastTrainedAt = metadata.lastTrainedAt ? new Date(metadata.lastTrainedAt) : null;
    detector.paramsSnapshot = metadata.paramsSnapshot ?? detector.paramsSnapshot;
    detector.lastAppliedOverrides =
      metadata.appliedOverrides ??
      metadata.paramsSnapshot?.appliedOverrides ??
      detector.lastAppliedOverrides;
    if (metadata.scaler) {
      detector.scaler.fromJSON(metadata.scaler);
    }
    const modelUri = `${modelRepository.getModelUri(itemId)}/model.json`;
    detector.model = await tf.loadLayersModel(modelUri);
    return detector;
  }
}
