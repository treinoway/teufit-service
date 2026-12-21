import { AsyncLocalStorage } from 'node:async_hooks';

// Wraps one model so the overridden methods receive the original method and the call arguments.
function wrapModel(model, methodOverrides) {
  return new Proxy(model, {
    get(target, method) {
      const override = methodOverrides[method];
      if (!override) return target[method];
      return (args) => override((originalArgs) => target[method](originalArgs), args);
    },
  });
}

/**
 * Wraps the prisma of a billing world so a test can fail or observe single calls and queue interactive transactions.
 * @param {object} prisma - the `prisma` of `createBillingWorld()`
 * @param {{ overrides?: Record<string, Record<string, Function>>, serializeTransactions?: boolean }} [options] -
 *   `overrides[model][method] = (original, args) => result`; `serializeTransactions` runs one interactive transaction at a
 *   time, the way a row lock taken first inside each transaction queues concurrent writers.
 * @returns {object} a prisma stand-in; interactive transactions receive this same wrapper as their client
 */
export function wrapBillingPrisma(prisma, { overrides = {}, serializeTransactions = false } = {}) {
  const insideTransaction = new AsyncLocalStorage();
  const models = new Map();
  let queue = Promise.resolve();

  const runTransaction = (work) => {
    if (typeof work !== 'function') return Promise.all(work);
    if (!serializeTransactions || insideTransaction.getStore()) return work(wrapped);
    const run = queue.then(() => insideTransaction.run(true, () => work(wrapped)));
    queue = run.catch(() => {});
    return run;
  };

  const wrapped = new Proxy(
    {},
    {
      get(_target, property) {
        if (property === 'then') return undefined;
        if (property === '$transaction') return runTransaction;
        if (!overrides[property]) return prisma[property];
        if (!models.has(property)) models.set(property, wrapModel(prisma[property], overrides[property]));
        return models.get(property);
      },
    },
  );
  return wrapped;
}
