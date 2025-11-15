import { fileURLToPath } from "url";
import path from "path";
import fs from "fs/promises";
import Redis from "redis";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ACCOUNTS = "./state/accounts.json";
const RATES = "./state/rates.json";
const LOG = "./state/log.json";

class DataManager {
  constructor() {
    this.initialized = false;
    this.redisClient = null;
    
    // Only State: In-memory caches for static ID:CURRENCY mappings (loaded at init, never change)
    this.idToCurrencyCache = new Map(); // ID -> currency
    this.currencyToIdCache = new Map(); // Currency -> ID
    this.currencyExistsCache = new Set(); // Set of valid Currencies
  }

  // Initialization using Redis
  async init() {
    if (this.initialized) return;

    try {
      // Connect to Redis
      this.redisClient = Redis.createClient({
        url: process.env.REDIS_URL || 'redis://localhost:6379'
      });
      await this.redisClient.connect();

      const accounts = await this._loadData(ACCOUNTS);
      const rates = await this._loadData(RATES);
      const log = await this._loadData(LOG);

      // Store accounts as Hash: currency -> balance (only dynamic data in Redis)
      // ID:CURRENCY mappings are static and cached in memory only
      for (const account of accounts) {
        await this.redisClient.hSet('accounts', account.currency, account.balance.toString());
        await this.redisClient.hSet('account:id:currency', account.id.toString(), account.currency);
        await this.redisClient.hSet('account:currency:id', account.currency, account.id.toString());
        
        // Populate in-memory caches for fast lookups (static mappings, never change)
        // No need to store in Redis since source of truth is accounts.json
        this.idToCurrencyCache.set(account.id.toString(), account.currency);
        this.currencyToIdCache.set(account.currency, account.id.toString());
        this.currencyExistsCache.add(account.currency);
      }

      // Store rates as Hash: "BASE:COUNTER" -> rate
      for (const [baseCurrency, counterRates] of Object.entries(rates)) {
        for (const [counterCurrency, rate] of Object.entries(counterRates)) {
          await this.redisClient.hSet('rates',
            `${baseCurrency}:${counterCurrency}`,
            rate.toString()
          );
        }
      }

      // Store log as List (newest entries will be pushed to the left)
      for (const entry of log.reverse()) {
        await this.redisClient.lPush('log', JSON.stringify(entry));
      }

      this.initialized = true;
      console.log('DataManager initialized successfully with Redis');
    } catch (error) {
      console.error('Failed to initialize DataManager:', error);
      throw error;
    }
  }

  // Private helper methods
  async _loadData(filePath) {
    try {
      const fullPath = path.join(process.cwd(), filePath);
      const raw = await fs.readFile(fullPath, 'utf8');
      return JSON.parse(raw);
    } catch (error) {
      if (error.code === 'ENOENT') {
        console.log(`File ${filePath} not found, using defaults`);
        return [];
      }
      throw error;
    }
  }


  // Public API - Data Access
  async getAccounts() {
    // Get all accounts from hash (O(N) but non-blocking, unlike keys())
    const accountsHash = await this.redisClient.hGetAll('accounts');
    const accounts = [];

    // Build accounts array using in-memory cache for ID lookups (faster than Redis)
    for (const [currency, balance] of Object.entries(accountsHash)) {
      let id = this.currencyToIdCache.get(currency);
      // Fallback to Redis if in-memory cache is not available (shouldn't happen in normal operation)
      if (!id) {
        id = await this.redisClient.hGet('account:currency:id', currency);
      }
      accounts.push({
        id: id ? parseInt(id) : undefined,
        currency,
        balance: parseFloat(balance)
      });
    }

    return accounts;
  }

  async getRates() {
    const ratesHash = await this.redisClient.hGetAll('rates');
    const rates = {};

    // Reconstruct nested object structure from "BASE:COUNTER" -> rate
    for (const [key, value] of Object.entries(ratesHash)) {
      const [baseCurrency, counterCurrency] = key.split(':');
      if (!rates[baseCurrency]) {
        rates[baseCurrency] = {};
      }
      rates[baseCurrency][counterCurrency] = parseFloat(value);
    }

    return rates;
  }

  async getLog() {
    const logList = await this.redisClient.lRange('log', 0, -1);
    return logList.map(entry => JSON.parse(entry));
  }

  async getAccountById(id) {
    // Use in-memory cache for ID -> currency lookup (faster than Redis)
    const currency = this.idToCurrencyCache.get(id.toString());
    if (!currency) return undefined;

    const balance = await this.redisClient.hGet('accounts', currency);
    return balance ? { id: parseInt(id), currency, balance: parseFloat(balance) } : undefined;
  }

  async getAccountByCurrency(currency) {
    const balance = await this.redisClient.hGet('accounts', currency);
    if (!balance) return undefined;

    // Get ID from in-memory cache (O(1) lookup, faster than Redis)
    const id = this.currencyToIdCache.get(currency);
    return id ? { id: parseInt(id), currency, balance: parseFloat(balance) } : undefined;
  }

  async getExchangeRate(baseCurrency, counterCurrency) {
    const rate = await this.redisClient.hGet('rates', `${baseCurrency}:${counterCurrency}`);
    return rate ? parseFloat(rate) : undefined;
  }

  async getAccountBalance(currency) {
    const balance = await this.redisClient.hGet('accounts', currency);
    return balance ? parseFloat(balance) : undefined;
  }

  // Atomic balance update for exchange operations (safe for horizontal scaling)
  // Returns: 1 if successful, 0 if insufficient balance, throws on error
  async atomicExchangeBalanceUpdate(counterCurrency, baseCurrency, counterAmount, baseAmount) {
    // Lua script for atomic check-and-update of both balances
    const luaScript = `
      local counterBalance = tonumber(redis.call('HGET', 'accounts', KEYS[1]))
      local baseBalance = tonumber(redis.call('HGET', 'accounts', KEYS[2]))

      if counterBalance == nil or baseBalance == nil then
        return -1
      end

      local counterAmount = tonumber(ARGV[1])
      local baseAmount = tonumber(ARGV[2])

      if counterBalance >= counterAmount then
        redis.call('HSET', 'accounts', KEYS[1], tostring(counterBalance - counterAmount))
        redis.call('HSET', 'accounts', KEYS[2], tostring(baseBalance + baseAmount))
        return 1
      else
        return 0
      end
    `;

    const result = await this.redisClient.eval(luaScript, {
      keys: [counterCurrency, baseCurrency],
      arguments: [counterAmount.toString(), baseAmount.toString()]
    });

    if (result === -1) {
      throw new Error('Account not found during atomic update');
    }

    return result;
  }

  // Public API - Data Modification
  async updateAccount(account) {
    // Use in-memory cache for lookup (faster than Redis)
    const currency = this.idToCurrencyCache.get(account.id.toString());

    if (!currency) {
      throw new Error(`Account ${account.id} not found`);
    }

    // Update balance in hash
    await this.redisClient.hSet('accounts', account.currency, account.balance.toString());

    // If currency changed, update the cache
    // Note: This should rarely/never happen since ID:CURRENCY mappings are static
    // No need to update Redis - mappings are only stored in memory cache
    if (currency !== account.currency) {
      // Remove old currency entry if it exists
      if (await this.redisClient.hExists('accounts', currency)) {
        await this.redisClient.hDel('accounts', currency);
      }
      
      // Update in-memory caches only (source of truth is accounts.json, not Redis)
      this.idToCurrencyCache.set(account.id.toString(), account.currency);
      this.currencyToIdCache.delete(currency);
      this.currencyToIdCache.set(account.currency, account.id.toString());
      this.currencyExistsCache.delete(currency);
      this.currencyExistsCache.add(account.currency);
    }
  }

  async updateAccountBalance(currency, newBalance) {
    if (!currency) {
      throw new Error(`Invalid currency: ${currency}`);
    }

    if (typeof newBalance !== 'number' || isNaN(newBalance)) {
      throw new Error('Balance must be a valid number');
    }

    if (newBalance < 0) {
      throw new Error('Balance cannot be negative');
    }

    await this.redisClient.hSet('accounts', currency, newBalance.toString());
  }

  async setExchangeRate(baseCurrency, counterCurrency, rate) {
    // Set the rate and its reciprocal
    await this.redisClient.hSet('rates', `${baseCurrency}:${counterCurrency}`, rate.toString());
    await this.redisClient.hSet('rates', `${counterCurrency}:${baseCurrency}`, (1 / rate).toFixed(5));
  }


  async addLogEntryAndSave(logEntry) {
    try {
      // Add to log list (push to front for newest first)
      await this.redisClient.lPush('log', JSON.stringify(logEntry));

      console.log(`Log entry added: ${logEntry.id}`);
      return logEntry;
    } catch (error) {
      console.error('Failed to add log entry:', error);
      throw error;
    }
  }

  // Public API - Persistence (no-op now that Redis handles it)
  async saveAccountsAndRates() {
    // Redis handles persistence automatically
  }

  // Public API - Status
  isInitialized() {
    return this.initialized;
  }

  async getStatus() {
    const accountsCount = await this.redisClient.hLen('accounts');
    const ratesCount = await this.redisClient.hLen('rates');
    const logsCount = await this.redisClient.lLen('log');

    return {
      initialized: this.initialized,
      accountsCount: accountsCount,
      ratesCount: ratesCount,
      logsCount: logsCount
    };
  }
}

// Create singleton instance
const dataManager = new DataManager();

export async function init() {
  await dataManager.init();
  console.log('State initialized with DataManager');
}

export function getAccounts() {
  return dataManager.getAccounts();
}

export function getRates() {
  return dataManager.getRates();
}

export function getLog() {
  return dataManager.getLog();
}

export { dataManager };

