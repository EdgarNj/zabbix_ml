# Zabbix TensorFlow Anomaly Detector

Полноценный Node.js-сервис для автоматического поиска аномалий в метриках Zabbix. Скрипт подключается к `ZABBIX API`, выгружает исторические данные, обучает на них autoencoder TensorFlow.js, сохраняет модели на диск и каждые три минуты проверяет новые точки. Повторные срабатывания для одного и того же таймстампа не дублируются, а старые модели reused при рестарте.

## Возможности
- Автообнаружение всех числовых элементов на переданных хостах/группах или явный список `itemid`.
- Обучение отдельной модели на каждый элемент, сохранение весов и статистик в `MODEL_STORAGE_DIR`.
- Регулярное переобучение на скользящем окне истории (по умолчанию 48 часов) и анализ свежих данных каждые 3 минуты.
- Оповещение в консоли о найденных аномалиях с указанием хоста, метрики, времени и значения.
- Автоматическое поднятие manual problem в Zabbix для новых аномалий (можно выключить конфигурацией).
- Гибкая конфигурация чувствительности, размера окна признаков и параметров обучения.

## Архитектура
```
Zabbix API ──► ZabbixClient ──► История метрик ─┐
                                               │
                           TensorFlow Autoencoder ◄─► Model Repository (models/)
                                               │
                                 Логика цикла ──► Console Logs / Alerts
```
Основные модули:
- `src/zabbixClient.js` — обёртка над JSON-RPC Zabbix API (логин, item.get, history.get).
- `src/tensorflow/anomalyDetector.js` — подготовка признаков, обучение/оценка autoencoder, сохранение/загрузка модели.
- `src/storage/modelRepository.js` — файловое хранилище весов и метаданных.
- `src/index.js` — главный цикл: загрузка моделей, обучение, детекция аномалий, удержание состояния.

## Требования
- Node.js 18+ (желательно LTS) с включённой поддержкой `node-gyp` для `@tensorflow/tfjs-node`.
- Доступ к Zabbix API (URL, логин+пароль или API token, права на чтение history/item).
- UNIX-подобная ОС с минимум 8 vCPU и 16 GB RAM для 150 хостов (см. рекомендации ниже).

## Установка
```bash
npm install
```

### Структура проекта
```
.env                  # локальные настройки (не коммитится)
models/               # сохраняемые модели (автосоздаётся)
src/
  config.js           # загрузка и проверка конфигурации
  index.js            # основной скрипт
  logger.js           # winston-логгер
  storage/
    modelRepository.js
  tensorflow/
    anomalyDetector.js
  zabbixClient.js
```

## Быстрый старт
1. Создайте `API token` либо пользователя с правами чтения в Zabbix.
2. Скопируйте `.env.example` (см. ниже) в `.env` и заполните обязательные параметры.
3. Убедитесь, что у Zabbix есть непрерывная история хотя бы за 48 часов (значение настраивается).
4. Запустите сервис:
   ```bash
   npm start
   ```
5. Первые циклы будут дольше (выгрузка истории и первичное обучение). После завершения в каталоге `models/` появятся папки с моделями по `itemid`.

## Конфигурация (.env)

> ✍️ Подробное описание всех ML-параметров, оверрайдов и рабочих сценариев см. в `docs/ml-configuration.md`.

### Обязательные параметры
```dotenv
ZABBIX_URL=https://zabbix.example.com
ZABBIX_USERNAME=api_user          # для Zabbix ≤ 6.2 используйте ZABBIX_USER
ZABBIX_PASSWORD=api_password
# или вместо логина/пароля
# ZABBIX_API_TOKEN=xxxxxxxxxxxxxxxx

MODEL_STORAGE_DIR=./models        # каталог для весов и метаданных
```

### Ограничение области мониторинга
```dotenv
# Отслеживать конкретные элементы (через запятую)
# ZABBIX_ITEM_IDS=29971,29972

# Ограничить список хостов/групп
# ZABBIX_HOST_IDS=10105,10106
# ZABBIX_HOST_GROUP_IDS=25,42
```
Если ничего не указано, скрипт возьмёт все числовые monitored items (value_type 0 и 3).

### Параметры временного окна и цикла
```dotenv
ZABBIX_HISTORY_HOURS=48          # глубина истории для обучения и оценки
ZABBIX_POLL_INTERVAL_SECONDS=180 # периодичность цикла (3 минуты)
```

### Настройки моделирования
```dotenv
ML_LOOKBACK_WINDOW=12            # размер скользящего окна для признаков
ML_TRAIN_SPLIT_RATIO=0.9         # доля данных на обучение (остальное на валидацию)
ML_ENCODING_DIM=12               # размер bottleneck слоя автоэнкодера
ML_EPOCHS=30
ML_BATCH_SIZE=64
ML_LEARNING_RATE=0.0005
ML_ANOMALY_STD_FACTOR=4          # порог: средняя ошибка + N*σ
ANOMALY_REPORT_WINDOW_MINUTES=15 # брать только свежие аномалии
ANOMALY_CREATE_PROBLEMS=true     # создавать manual problem в Zabbix
ANOMALY_PROBLEM_SEVERITY=3       # 0..5 (Not classified..Disaster)
ANOMALY_PROBLEM_MANUAL_CLOSE=true
# ANOMALY_PROBLEM_NAME=Anomaly detected on {host}: {item}
# ANOMALY_PROBLEM_MESSAGE=Anomaly detected at {timestamp} value={value} error={error}
# ANOMALY_PROBLEM_TAGS=anomaly:ml,detector:autoencoder
# ANOMALY_ALERT_METHODS=issue.create,problem.create,event.create
```
Чем выше `ML_ANOMALY_STD_FACTOR`, тем устойчивее к небольшим всплескам. Увеличение `ML_LOOKBACK_WINDOW` делает модель менее чувствительной к краткосрочным импульсам.

`ANOMALY_CREATE_PROBLEMS` включает обращение к `problem.create`: каждое новое срабатывание создаёт manual problem с шаблонами имени и сообщения. Доступные плейсхолдеры — `{host}`, `{item}`, `{itemid}`, `{timestamp}`, `{value}`, `{error}`. Теги задаются как `tag:value` через запятую и дополняют стандартные (`host`, `itemid`, `item`).
`ANOMALY_ALERT_METHODS` задаёт порядок попыток (`issue.create`, `problem.create`, `event.create`). По умолчанию список определяется версией Zabbix. При ошибке «Method not found» скрипт автоматически пробует следующий метод и отключает создание проблем, если ничего не подошло.

### Дополнительно
```dotenv
ZABBIX_TIMEOUT_MS=20000          # таймаут запросов к API
LOG_LEVEL=info                   # debug / info / warn / error
```

## Интерпретация логов
- `Authenticated to Zabbix` / `Используется Zabbix API token` — успешная авторизация.
- `Обучена модель для host=... item=...` — модель обучена и сохранена.
- `Аномалия: host=... item=... время=... value=... error=...` — новое срабатывание. Повторно тот же `timestamp` не появится, пока не возникнет новая аномалия.
- `Создана проблема в Zabbix: host=... item=...` — API успешно создал manual problem для аномалии.
- `Для item X нет готовой модели. Пропускаю` — истории недостаточно или обучение завершилось ошибкой. Обычно решается увеличением окна истории либо ожиданием следующего цикла.

## Тонкая настройка
- **Слишком много ложных тревог** — увеличьте `ML_ANOMALY_STD_FACTOR` (например, 5–6), расширьте `ML_LOOKBACK_WINDOW`, увеличьте `ML_ENCODING_DIM`.
- **Модель пропускает проблемы** — уменьшите `ML_ANOMALY_STD_FACTOR`, сократите `ML_LOOKBACK_WINDOW`, снизьте `ML_TRAIN_SPLIT_RATIO` (например, 0.8) или уменьшите `ML_ENCODING_DIM`.
- **Цикл не успевает за 3 минуты** — уменьшите `ZABBIX_HISTORY_HOURS`, увеличьте `ZABBIX_POLL_INTERVAL_SECONDS` или масштабируйте ресурсы сервера (см. ниже).

## Рекомендуемые ресурсы
Для 150 хостов с ~40 метриками и окном 10 дней: 
- CPU: 8 vCPU (лучше 12–16 для запаса).
- RAM: 16 GB минимум, 24–32 GB если метрик больше.
- Диск: SSD 100 GB+ (из них ~5 GB под модели и логи).
- Сеть: учитывайте до 3 GB трафика на первичную выгрузку и сотни MB на каждую переобучающую выборку.
Настройте отдельный Zabbix Proxу или резервный API, если основной сервер может не выдержать нагрузки.

## Обновления и обслуживание
1. Меняйте параметры в `.env`, перезапускайте `npm start` — модели переобучатся на следующем цикле.
2. Каталог `models/` можно архивировать для резервного копирования; при удалении скрипт обучит модели заново.
3. Для обновления зависимостей:
   ```bash
   npm update
   ```
4. Логи сохраняйте с помощью ротации shell (`npm start >> detector.log 2>&1`).

## Устранение неисправностей
| Проблема | Причина | Решение |
|----------|---------|---------|
| `Invalid URL` | `ZABBIX_URL` без схемы | Укажите `http(s)://` либо оставьте автоматическое добавление.|
| `unexpected parameter "user"` | Новая версия API | Используйте `ZABBIX_USERNAME` или API token.
| `unexpected parameter "auth"` | Используется токен, а не заголовок | Не задавайте логин/пароль при токене, библиотека сама добавит `Authorization`.
| `Model not trained` | Недостаточно точек для обучения | Увеличьте `ZABBIX_HISTORY_HOURS` или подождите ещё пару циклов.
| Слишком много WARN | Порог слишком низкий | Увеличьте `ML_ANOMALY_STD_FACTOR` / `ML_ENCODING_DIM`.
| `Не удалось создать проблему ...` | метод отсутствует/нет прав | Убедитесь, что роли разрешают вызов (`issue.create`/`problem.create`/`event.create`) или измените `ANOMALY_ALERT_METHODS`/выключите `ANOMALY_CREATE_PROBLEMS`.

## Полезные команды
```bash
npm start                  # запустить цикл в Foreground
npm start >> run.log &     # запустить в фоне
ls models                  # проверить, что модели сохранились
rm -rf models/*            # очистить и переобучить всё заново
```

## Лицензия
Скрипт предназначен для внутреннего использования. Добавьте собственную лицензию при необходимости.
