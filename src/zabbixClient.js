import axios from 'axios';
import { subHours, formatISO } from 'date-fns';
import { config } from './config.js';
import { logger } from './logger.js';

const valueTypeToHistory = {
  0: 0, // numeric float
  3: 3 // numeric unsigned
};

const buildItemParams = () => {
  const params = {
    output: ['itemid', 'name', 'value_type'],
    selectHosts: ['hostid', 'host'],
    sortfield: 'name',
    monitored: true
  };

  if (!config.zabbix.autoDiscoverItems && config.zabbix.itemIds.length) {
    params.itemids = config.zabbix.itemIds;
  }

  if (config.zabbix.hostIds.length) {
    params.hostids = config.zabbix.hostIds;
  }

  if (config.zabbix.hostGroupIds.length) {
    params.groupids = config.zabbix.hostGroupIds;
  }

  if (config.zabbix.autoDiscoverItems) {
    params.filter = { value_type: Object.keys(valueTypeToHistory) };
  }

  return params;
};

export class ZabbixClient {
  constructor() {
    const headers = { 'Content-Type': 'application/json-rpc' };
    this.useToken = Boolean(config.zabbix.apiToken);
    this.tokenLogShown = false;
    if (this.useToken) {
      headers.Authorization = `Bearer ${config.zabbix.apiToken}`;
    }

    this.baseUrl = `${config.zabbix.url}/api_jsonrpc.php`;
    this.axios = axios.create({
      baseURL: this.baseUrl,
      headers,
      timeout: config.zabbix.apiTimeoutMs
    });
    this.authToken = null;
    this.apiVersion = null;
    this.alertMethod = null;
    this.alertMethodCandidates = config.alerts.methodPreference.length
      ? [...config.alerts.methodPreference]
      : null;
  }

  async login() {
    if (this.useToken) {
      if (!this.tokenLogShown) {
        logger.info('Используется Zabbix API token');
        this.tokenLogShown = true;
      }
      return null;
    }
    const attemptLogin = async (loginField) => {
      const payload = {
        jsonrpc: '2.0',
        method: 'user.login',
        params: {
          [loginField]: config.zabbix.username,
          password: config.zabbix.password
        },
        id: 1
      };
      logger.debug('Authenticating with Zabbix API using %s', loginField);
      const { data } = await this.axios.post('', payload);
      if (data.error) {
        throw new Error(`Zabbix login failed: ${JSON.stringify(data.error)}`);
      }
      return data.result;
    };

    try {
      this.authToken = await attemptLogin(config.zabbix.loginField);
    } catch (error) {
      if (
        config.zabbix.loginField === 'user' &&
        /unexpected parameter \"user\"/i.test(error.message)
      ) {
        logger.warn('Zabbix отверг параметр "user". Пробуем авторизацию через "username"');
        this.authToken = await attemptLogin('username');
      } else {
        throw error;
      }
    }

    logger.info('Authenticated to Zabbix');
    return this.authToken;
  }

  async call(method, params = {}, { skipAuth = false } = {}) {
    if (!skipAuth && !this.useToken && !this.authToken && method !== 'user.login') {
      await this.login();
    }
    const payload = {
      jsonrpc: '2.0',
      method,
      params,
      id: Date.now(),
      ...(this.authToken ? { auth: this.authToken } : {})
    };

    const { data } = await this.axios.post('', payload);
    if (data.error) {
      const error = new Error(`Zabbix API error on ${method}: ${JSON.stringify(data.error)}`);
      if (data.error.data?.includes('Session terminated')) {
        this.authToken = null;
      }
      throw error;
    }
    return data.result;
  }

  async listMonitoredItems() {
    const params = buildItemParams();
    const items = await this.call('item.get', params);
    const validItems = items.filter((item) => valueTypeToHistory[Number(item.value_type)] !== undefined);
    logger.info('Loaded %d monitored item(s)', validItems.length);
    return validItems.map((item) => ({
      itemId: item.itemid,
      name: item.name,
      valueType: Number(item.value_type),
      host: item.hosts?.[0]
    }));
  }

  async getHistory(item, fromDate) {
    const historyType = valueTypeToHistory[item.valueType];
    if (historyType === undefined) {
      throw new Error(`Unsupported value_type ${item.valueType} for item ${item.itemId}`);
    }
    const params = {
      history: historyType,
      itemids: [item.itemId],
      time_from: Math.floor(fromDate.getTime() / 1000),
      sortfield: 'clock',
      sortorder: 'ASC',
      output: 'extend'
    };
    const result = await this.call('history.get', params);
    return result.map((entry) => ({
      clock: new Date(Number(entry.clock) * 1000),
      value: Number(entry.value)
    }));
  }

  async fetchHistoricalData(items) {
    const windowStart = subHours(new Date(), config.zabbix.historyWindowHours);
    logger.info('Fetching history for %d item(s) from %s', items.length, formatISO(windowStart));
    const historyPerItem = await Promise.all(
      items.map(async (item) => {
        const history = await this.getHistory(item, windowStart);
        return { item, history };
      })
    );
    return historyPerItem.filter(({ history }) => history.length);
  }

  async getApiVersion() {
    if (this.apiVersion) {
      return this.apiVersion;
    }
    const payload = {
      jsonrpc: '2.0',
      method: 'apiinfo.version',
      params: {},
      id: Date.now()
    };

    const client = axios.create({
      baseURL: this.baseUrl,
      headers: { 'Content-Type': 'application/json-rpc' },
      timeout: config.zabbix.apiTimeoutMs
    });

    const { data } = await client.post('', payload);
    if (data.error) {
      throw new Error(`Zabbix API error on apiinfo.version: ${JSON.stringify(data.error)}`);
    }
    this.apiVersion = data.result;
    return this.apiVersion;
  }

  async ensureAlertMethod() {
    if (!config.alerts.createProblems) {
      return null;
    }
    if (this.alertMethod) {
      return this.alertMethod;
    }

    if (!this.alertMethodCandidates) {
      try {
        const version = await this.getApiVersion();
        const [majorStr, minorStr = '0'] = version.split('.');
        const major = Number(majorStr);
        const minor = Number(minorStr);
        if (major > 7 || (major === 7 && minor >= 4)) {
          this.alertMethodCandidates = ['issue.create', 'problem.create', 'event.create'];
        } else if (major >= 5) {
          this.alertMethodCandidates = ['problem.create', 'event.create'];
        } else {
          this.alertMethodCandidates = ['event.create'];
        }
        logger.debug('Определена версия Zabbix API %s, методы оповещений: %s', version, this.alertMethodCandidates.join(', '));
      } catch (error) {
        logger.warn('Не удалось определить версию API Zabbix: %s', error.message);
        this.alertMethodCandidates = ['issue.create', 'problem.create', 'event.create'];
      }
    }

    return null;
  }

  async dispatchAlert(method, payload) {
    const { name, message, severity, manualClose, tags, clock, hostId } = payload;
    const sanitize = (obj) =>
      Object.fromEntries(
        Object.entries(obj).filter(([, value]) => value !== undefined && value !== null)
      );
    switch (method) {
      case 'issue.create': {
        const params = {
          name,
          severity,
          manual_close: manualClose ? 1 : 0,
          description: message,
          occurred_at: clock,
          tags,
          hosts: hostId ? [{ hostid: hostId }] : undefined
        };
        return this.call('issue.create', sanitize(params));
      }
      case 'problem.create': {
        const params = {
          name,
          severity,
          manual_close: manualClose ? 1 : 0,
          tags,
          message,
          opdata: message,
          event_time: clock,
          hostid: hostId
        };
        return this.call('problem.create', sanitize(params));
      }
      case 'event.create': {
        const params = {
          name,
          severity,
          value: 1,
          eventsource: 5,
          manual_close: manualClose ? 1 : 0,
          clock,
          tags,
          opdata: message
        };
        return this.call('event.create', sanitize(params));
      }
      default:
        throw new Error(`Unsupported alert method ${method}`);
    }
  }

  async createAlert(payload) {
    await this.ensureAlertMethod();
    if (!config.alerts.createProblems) {
      return null;
    }

    const candidates = this.alertMethod ? [this.alertMethod] : [...this.alertMethodCandidates];
    const errors = [];

    for (const method of candidates) {
      try {
        const result = await this.dispatchAlert(method, payload);
        this.alertMethod = method;
        return result;
      } catch (error) {
        const message = error.message ?? String(error);
        if (/Method not found|Incorrect method/i.test(message)) {
          errors.push(`${method}: unavailable`);
          continue;
        }
        if (/Invalid parameter|Incorrect parameter/i.test(message)) {
          errors.push(`${method}: invalid params - ${message}`);
          continue;
        }
        throw error;
      }
    }

    config.alerts.createProblems = false;
    if (errors.length) {
      throw new Error(`All alert methods failed (${errors.join('; ')})`);
    }
    throw new Error('Alert method unavailable');
  }
}
