import { nanoid } from "nanoid";
import { dataManager } from "./state.js";

//call to initialize the exchange service
export async function init() {
  await dataManager.init();
}

//returns all internal accounts
export function getAccounts() {
  return dataManager.getAccounts();
}

//sets balance for an account
export async function setAccountBalance(accountId, balance) {
  const account = await dataManager.getAccountById(parseInt(accountId));

  if (!account) {
    throw new Error(`Account ${accountId} not found`);
  }

  try {
    await dataManager.updateAccountBalance(account.currency, balance);
    return { success: true, account };
  } catch (error) {
    throw new Error(`Failed to update account balance: ${error.message}`);
  }
}

//returns all current exchange rates
export function getRates() {
  return dataManager.getRates();
}

//returns the whole transaction log
export function getLog() {
  return dataManager.getLog();
}

//sets the exchange rate for a given pair of currencies, and the reciprocal rate as well
export async function setRate(rateRequest) {
  const { baseCurrency, counterCurrency, rate } = rateRequest;

  if (rate <= 0) {
    throw new Error('Rate must be positive');
  }

  await dataManager.setExchangeRate(baseCurrency, counterCurrency, rate);

  return { success: true, rate, reciprocalRate: Number((1 / rate).toFixed(5)) };
}

//executes an exchange operation
export async function exchange(exchangeRequest) {
  const {
    baseCurrency,
    counterCurrency,
    baseAccountId: clientBaseAccountId,
    counterAccountId: clientCounterAccountId,
    baseAmount,
  } = exchangeRequest;

  const exchangeRate = await dataManager.getExchangeRate(baseCurrency, counterCurrency);
  if (!exchangeRate) {
    throw new Error(`Exchange rate not found for ${baseCurrency}/${counterCurrency}`);
  }

  //compute the requested (counter) amount
  const counterAmount = baseAmount * exchangeRate;

  const baseAccount = await dataManager.getAccountByCurrency(baseCurrency);
  const counterAccount = await dataManager.getAccountByCurrency(counterCurrency);

  if (!baseAccount) {
    throw new Error(`Base currency account not found for ${baseCurrency}`);
  }

  if (!counterAccount) {
    throw new Error(`Counter currency account not found for ${counterCurrency}`);
  }

  //construct the result object with defaults
  const exchangeResult = {
    id: nanoid(),
    ts: new Date(),
    ok: false,
    request: exchangeRequest,
    exchangeRate: exchangeRate,
    counterAmount: 0.0,
    obs: null,
  };

  //try to transfer from clients' base account (transfer service handles client balance checks)
  if (await transfer(clientBaseAccountId, baseAccount.id, baseAmount)) {
    //try to transfer to clients' counter account (transfer service handles client balance checks)
    if (await transfer(counterAccount.id, clientCounterAccountId, counterAmount)) {
      //BOTH transfers succeeded - now atomically update our internal balances in Redis
      //This atomic operation checks balance AND updates in a single Redis transaction (safe for horizontal scaling)
      const updateResult = await dataManager.atomicExchangeBalanceUpdate(
        counterCurrency,
        baseCurrency,
        counterAmount,
        baseAmount
      );

      if (updateResult === 1) {

        exchangeResult.ok = true;
        exchangeResult.counterAmount = counterAmount;
      } else {
        //Insufficient balance (another concurrent request consumed it)
        //Rollback both transfers in reverse order
        await transfer(clientCounterAccountId, counterAccount.id, counterAmount);
        await transfer(baseAccount.id, clientBaseAccountId, baseAmount);
        exchangeResult.obs = "Not enough funds on counter currency account (concurrent update)";
      }
    } else {
      //could not transfer to clients' counter account, return base amount to client
      await transfer(baseAccount.id, clientBaseAccountId, baseAmount);
      exchangeResult.obs = "Could not transfer to clients' account";
    }
  } else {
    //could not withdraw from clients' account
    exchangeResult.obs = "Could not withdraw from clients' account";
  }

  //log the transaction - Redis handles persistence
  await dataManager.addLogEntryAndSave(exchangeResult);

  return exchangeResult;
}

// internal - call transfer service to execute transfer between accounts
async function transfer(fromAccountId, toAccountId, amount) {
  const min = 200;
  const max = 400;
  return new Promise((resolve) =>
    setTimeout(() => resolve(true), Math.random() * (max - min + 1) + min)
  );
}

