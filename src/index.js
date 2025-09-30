import { formatISO } from 'date-fns';
import { config } from './config.js';
import { logger } from './logger.js';
import { ZabbixClient } from './zabbixClient.js';
import { AnomalyDetector } from './tensorflow/anomalyDetector.js';
import { modelRepository } from './storage/modelRepository.js';

const detectors = new Map();
const itemMetadata = new Map();
const itemsWithoutModel = new Set();
const disabledItems = new Set();
const reportedAnomalies = new Map();
let monitoredItems = [];

const formatTemplate = (template, variables) =>
  template.replace(/\{(\w+)\}/g, (match, key) => {
    return Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : match;
  });

const hydrateMetadata = async (client) => {
  const items = await client.listMonitoredItems();
  if (!items.length) {
    throw new Error('Zabbix вернул 0 доступных элементов. Уточните фильтры или права.');
  }
  monitoredItems = items;
  itemMetadata.clear();
  itemsWithoutModel.clear();

  await Promise.all(
    items.map(async (item) => {
      const context = { itemId: item.itemId, hostId: item.host?.hostid };
      itemMetadata.set(item.itemId, {
        hostId: item.host?.hostid,
        hostName: item.host?.host ?? 'unknown-host',
        itemName: item.name,
        valueType: item.valueType
      });

      const isDisabled = config.ml.isItemDisabled(context);
      if (isDisabled) {
        disabledItems.add(item.itemId);
      } else {
        disabledItems.delete(item.itemId);
      }

      try {
        const persisted = await AnomalyDetector.load(item.itemId, context);
        if (persisted?.isReady()) {
          persisted.setContext(context);
          detectors.set(item.itemId, persisted);
          itemsWithoutModel.delete(item.itemId);
          if (isDisabled) {
            logger.info(
              'Модель загружена, но элемент отключён конфигурацией: host=%s item=%s',
              item.host?.host ?? 'unknown',
              item.name
            );
          } else {
            logger.info(
              'Загружена сохранённая модель для host=%s item=%s',
              item.host?.host ?? 'unknown',
              item.name
            );
          }
        } else {
          itemsWithoutModel.add(item.itemId);
        }
      } catch (error) {
        itemsWithoutModel.add(item.itemId);
        logger.warn('Не удалось загрузить модель для item %s: %s', item.itemId, error.message);
      }
    })
  );

  const hostCount = new Set(items.map((item) => item.host?.hostid)).size;
  logger.info('Подписаны на %d элемент(ов) с %d хост(ов)', items.length, hostCount);
};

const ensureDetector = (itemId, context = {}) => {
  if (!detectors.has(itemId)) {
    detectors.set(itemId, new AnomalyDetector(context));
  }
  const detector = detectors.get(itemId);
  detector.setContext(context);
  return detector;
};

const trainDetectors = async (historyPerItem) => {
  for (const { item, history } of historyPerItem) {
    const context = { itemId: item.itemId, hostId: item.host?.hostid };
    const info = itemMetadata.get(item.itemId);
    const hostName = info?.hostName ?? item.host?.host ?? 'unknown-host';
    const itemName = info?.itemName ?? item.itemId;
    const mlConfig = config.ml.resolveContext(context);

    if (mlConfig.disabled) {
      if (!disabledItems.has(item.itemId)) {
        logger.info(
          'Элемент отключён конфигурацией: host=%s item=%s. Пропускаю обучение и оценку',
          hostName,
          itemName
        );
      }
      disabledItems.add(item.itemId);
      itemsWithoutModel.delete(item.itemId);
      continue;
    }

    disabledItems.delete(item.itemId);
    const detector = ensureDetector(item.itemId, context);

    if (mlConfig.skipTraining) {
      if (!detector.isReady()) {
        itemsWithoutModel.add(item.itemId);
        logger.warn(
          'Обучение отключено конфигурацией, модель отсутствует: host=%s item=%s',
          hostName,
          itemName
        );
      }
      continue;
    }

    if (history.length < mlConfig.minHistoryLength) {
      if (!detector.isReady()) {
        itemsWithoutModel.add(item.itemId);
      }
      logger.debug(
        'Недостаточно истории для обучения host=%s item=%s (есть %d, требуется %d)',
        hostName,
        itemName,
        history.length,
        mlConfig.minHistoryLength
      );
      continue;
    }

    const lookback = mlConfig.lookbackWindow;
    if (history.length <= lookback) {
      if (!detector.isReady()) {
        itemsWithoutModel.add(item.itemId);
      }
      logger.debug(
        'История короче окна lookback для host=%s item=%s (history=%d, lookback=%d)',
        hostName,
        itemName,
        history.length,
        lookback
      );
      continue;
    }

    const featureCount = history.length - lookback;
    if (featureCount < mlConfig.minTrainingSamples) {
      if (!detector.isReady()) {
        itemsWithoutModel.add(item.itemId);
      }
      logger.debug(
        'Недостаточно окон для обучения host=%s item=%s (есть %d, требуется %d)',
        hostName,
        itemName,
        featureCount,
        mlConfig.minTrainingSamples
      );
      continue;
    }

    if (mlConfig.retrainIntervalMinutes > 0 && detector.lastTrainedAt) {
      const minutesSince = (Date.now() - detector.lastTrainedAt.getTime()) / 60000;
      if (minutesSince < mlConfig.retrainIntervalMinutes) {
        logger.debug(
          'Пропускаю переобучение host=%s item=%s: прошло %.1f мин (минимум %d)',
          hostName,
          itemName,
          minutesSince,
          mlConfig.retrainIntervalMinutes
        );
        continue;
      }
    }

    try {
      const featureMetadata = await detector.train(history, context);
      await detector.save(item.itemId);
      itemsWithoutModel.delete(item.itemId);
      logger.info(
        'Обучена модель для host=%s item=%s (образцов: %d)',
        hostName,
        itemName,
        featureMetadata.length
      );
    } catch (error) {
      const hasReadyModel = detectors.get(item.itemId)?.isReady();
      if (!hasReadyModel) {
        itemsWithoutModel.add(item.itemId);
      }
      logger.error('Ошибка обучения для item %s: %s', item.itemId, error.message);
    }
  }
};

const evaluateLatest = async (client, historyPerItem) => {
  const anomalies = [];
  const windowStart = Date.now() - config.reporting.windowMinutes * 60 * 1000;
  const noAnomalyValue = config.statusBoard.initialValue ?? '0';
  const statusMode = config.statusBoard.mode;

  const monitoredHosts = new Map();
  itemMetadata.forEach((meta) => {
    const hostId = meta.hostId;
    if (!hostId || monitoredHosts.has(hostId)) {
      return;
    }
    monitoredHosts.set(hostId, meta.hostName ?? 'unknown-host');
  });

  for (const { item, history } of historyPerItem) {
    const info = itemMetadata.get(item.itemId);
    const context = { itemId: item.itemId, hostId: info?.hostId ?? item.host?.hostid };
    const hostName = info?.hostName ?? item.host?.host ?? 'unknown-host';
    const itemName = info?.itemName ?? item.itemId;
    const mlConfig = config.ml.resolveContext(context);

    if (mlConfig.disabled) {
      disabledItems.add(item.itemId);
      itemsWithoutModel.delete(item.itemId);
      continue;
    }

    disabledItems.delete(item.itemId);
    const detector = detectors.get(item.itemId);
    if (!detector?.isReady()) {
      if (!itemsWithoutModel.has(item.itemId)) {
        if (mlConfig.skipTraining) {
          logger.debug(
            'Модель отсутствует и обучение отключено: host=%s item=%s',
            hostName,
            itemName
          );
        } else {
          logger.warn('Для item %s нет готовой модели. Пропускаю', item.itemId);
        }
        itemsWithoutModel.add(item.itemId);
      }
      continue;
    }

    if (mlConfig.skipEvaluation) {
      logger.debug('Оценка отключена для host=%s item=%s', hostName, itemName);
      continue;
    }

    if (history.length <= detector.lookback) {
      logger.debug(
        'Недостаточно данных для оценки host=%s item=%s (history=%d, lookback=%d)',
        hostName,
        itemName,
        history.length,
        detector.lookback
      );
      continue;
    }
    try {
      const itemAnomalies = detector.evaluate(history, context);
      const metadata = info;
      let maxTimestamp = reportedAnomalies.get(item.itemId) ?? 0;
      for (const anomaly of itemAnomalies) {
        const anomalyTime = anomaly.timestamp.getTime();
        if (anomalyTime <= maxTimestamp) {
          continue;
        }
        if (anomalyTime < windowStart) {
          continue;
        }
        maxTimestamp = Math.max(maxTimestamp, anomalyTime);
        const value = anomaly.featureVector[0];
        const errorValue = anomaly.error;
        const timestampIso = formatISO(anomaly.timestamp);
        const clock = Math.floor(anomalyTime / 1000);
        anomalies.push({
          hostId: metadata?.hostId ?? item.host?.hostid,
          hostName,
          itemName,
          timestamp: timestampIso,
          error: errorValue,
          value
        });

        if (config.alerts.createProblems) {
          const templateVars = {
            host: hostName,
            item: itemName,
            itemid: item.itemId,
            timestamp: timestampIso,
            value: value.toFixed(4),
            error: errorValue.toFixed(6)
          };
          const name = formatTemplate(config.alerts.nameTemplate, templateVars);
          const message = formatTemplate(config.alerts.messageTemplate, templateVars);
          const baseTags = [
            { tag: 'host', value: hostName },
            { tag: 'itemid', value: item.itemId.toString() },
            { tag: 'item', value: itemName }
          ];
          const tags = [...baseTags, ...config.alerts.tags];
          try {
            await client.createAlert({
              name,
              message,
              severity: config.alerts.severity,
              manualClose: config.alerts.manualClose,
              tags,
              clock,
              opdata: message,
              hostId: metadata?.hostId
            });
            logger.info(
              'Создана проблема в Zabbix: host=%s item=%s timestamp=%s',
              hostName,
              itemName,
              timestampIso
            );
          } catch (problemError) {
            logger.error(
              'Не удалось создать проблему в Zabbix для item %s: %s',
              item.itemId,
              problemError.message
            );
            continue;
          }
        }
      }
      reportedAnomalies.set(item.itemId, maxTimestamp);
    } catch (error) {
      logger.error('Ошибка оценки для item %s: %s', item.itemId, error.message);
    }
  }

  if (!anomalies.length) {
    logger.info('No anomalies detected on this cycle');
    if (statusMode === 'per-host') {
      for (const [hostId, hostName] of monitoredHosts.entries()) {
        await client.updateStatusBoard(noAnomalyValue, { hostId, hostName });
      }
    } else {
      try {
        await client.updateStatusBoard(noAnomalyValue);
      } catch (error) {
        logger.debug('Не удалось обновить статус (нет аномалий): %s', error.message);
      }
    }
    return;
  }

  anomalies.sort((a, b) => a.error - b.error);
  const grouped = new Map();
  anomalies.forEach((anomaly) => {
    const hostKey = anomaly.hostId ?? anomaly.hostName;
    if (!grouped.has(hostKey)) {
      grouped.set(hostKey, {
        hostId: anomaly.hostId,
        hostName: anomaly.hostName,
        entries: []
      });
    }
    grouped.get(hostKey).entries.push(anomaly);
  });

  const summaryLines = Array.from(grouped.values())
    .sort((a, b) => a.hostName.localeCompare(b.hostName))
    .map((group) => {
      const details = group.entries
        .map(
          (anomaly) =>
            `  • ${anomaly.itemName} @ ${anomaly.timestamp} value=${anomaly.value.toFixed(4)} error=${anomaly.error.toFixed(6)}`
        )
        .join('\n');
      return `${group.hostName} (${group.entries.length}):\n${details}`;
    });

  logger.warn('Аномалии за цикл:\n%s', summaryLines.join('\n'));

  if (statusMode === 'per-host') {
    const hostsWithAnomalies = new Set();
    for (const group of grouped.values()) {
      const payload = group.entries
        .map(
          (anomaly) =>
            `• ${anomaly.itemName} @ ${anomaly.timestamp} value=${anomaly.value.toFixed(4)} error=${anomaly.error.toFixed(6)}`
        )
        .join('\n');
      await client.updateStatusBoard(payload, {
        hostId: group.hostId,
        hostName: group.hostName
      });
      if (group.hostId) {
        hostsWithAnomalies.add(group.hostId);
      }
    }

    for (const [hostId, hostName] of monitoredHosts.entries()) {
      if (!hostsWithAnomalies.has(hostId)) {
        await client.updateStatusBoard(noAnomalyValue, { hostId, hostName });
      }
    }
  } else {
    const statusMessage = summaryLines.join('\n');
    try {
      await client.updateStatusBoard(statusMessage);
    } catch (error) {
      logger.debug('Не удалось обновить статус (есть аномалии): %s', error.message);
    }
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runCycle = async (client) => {
  const historyPerItem = await client.fetchHistoricalData(monitoredItems);
  if (!historyPerItem.length) {
    logger.warn('Не удалось получить исторические данные ни для одного элемента');
    return;
  }
  await trainDetectors(historyPerItem);
  await evaluateLatest(client, historyPerItem);
};

const main = async () => {
  const client = new ZabbixClient();
  await modelRepository.ensureBaseDir();
  await hydrateMetadata(client);
  try {
    await client.initializeStatusBoards(monitoredItems);
  } catch (error) {
    logger.error('Не удалось подготовить статусные item: %s', error.message);
  }
  while (true) {
    logger.info('Запуск цикла обучения и оценки');
    await runCycle(client);
    logger.info('Цикл завершён, сон %d сек', config.zabbix.pollIntervalSeconds);
    await sleep(config.zabbix.pollIntervalSeconds * 1000);
  }
};

main().catch((error) => {
  logger.error('Fatal error: %s', error.stack ?? error.message);
  process.exit(1);
});
