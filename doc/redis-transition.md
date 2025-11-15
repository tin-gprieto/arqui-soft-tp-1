# Redis Integration for Exchange Service

## Overview

This document describes the Redis integration for the exchange service, implementing atomic operations using Lua scripts to ensure data consistency across horizontally scaled API instances.

## Architecture

### Components

- **API Service**: Multiple instances (horizontally scalable)
- **Redis**: Single instance storing all exchange state
- **Transfer Service**: External service handling client account transfers
- **Nginx**: Load balancer distributing requests across API instances

### Data Storage

Redis stores three primary data structures:

1. **Hash: `accounts`** - Maps currency to balance
   - Key format: `currency -> balance`
   - Example: `"USD" -> "60000"`

2. **Hash: `rates`** - Maps currency pairs to exchange rates
   - Key format: `"BASE:COUNTER" -> rate`
   - Example: `"ARS:USD" -> "0.00068"`

3. **List: `log`** - Transaction history
   - Format: JSON strings pushed to list (newest first)

### Additional Mappings (In-Memory Cache)

- **Hash: `account:id:currency`** - Maps account ID to currency (cached in memory)
- **Hash: `account:currency:id`** - Maps currency to account ID (cached in memory)

## Critical Implementation: Atomic Balance Updates

### Problem Statement

When multiple API instances process concurrent exchange requests, race conditions can occur:

1. Instance A reads balance: 40,000 EUR
2. Instance B reads balance: 40,000 EUR
3. Both instances check: sufficient funds
4. Instance A updates: 40,000 - 30,000 = 10,000 EUR
5. Instance B updates: 40,000 - 30,000 = 10,000 EUR
6. Final balance: 10,000 EUR (should be -20,000 or reject one request)

### Solution: Redis Lua Script

**Lua scripts execute atomically on the Redis server. No other operation can execute during script execution.**


```javascript
async atomicExchangeBalanceUpdate(counterCurrency, baseCurrency, counterAmount, baseAmount) {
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

  if (result === -1) throw new Error('Account not found during atomic update');
  return result;
}
```


## Concurrency Guarantees

### Redis Single-Threaded Execution

Redis processes all commands on a single thread. When a Lua script executes:

1. All other commands are blocked
2. Script executes atomically (all-or-nothing)
3. No interleaving of operations possible
4. Commands queue until script completes

### Lua Script Timeout

- Default timeout: 5 seconds (`lua-time-limit`)
- After timeout: Redis returns BUSY errors but does not kill script
- Our script execution time: < 1ms (4 Redis operations)

### Blocking Behavior

While Lua script executes:
- All Redis operations block (reads and writes)
- Operations queue in FIFO order
- Client requests wait for script completion
- No timeout on client side for short scripts

## Implementation Changes

### Files Modified

1. **app.js**
   - Added `async` and `await` to GET endpoints:
     - `GET /accounts`
     - `GET /rates`
     - `GET /log`

2. **docker-compose.yml**
   - Added Redis service (redis:7.4-alpine)
   - Configured Redis persistence (AOF enabled)
   - Added volume: `redis_data`
   - Added environment variable: `REDIS_URL=redis://redis:6379`
   - Configured service dependencies and links

## Load test results
![Load test results](img/load-redis.png)

## Spike test results
![Spike test results](img/spike-redis.png)

## Stress test results
![Stress test results](img/stress-redis.png)

## Breakpoint test results
![Breakpoint test results](img/breakpoint-redis.png)
