/**
 * In-memory Prisma stand-in for the app banner unit tests.
 *
 * It evaluates real `where` (scalar, list and relation filters), `select`, `include`, `orderBy` and
 * `_max` aggregates over plain rows, so the tests assert behaviour (what is stored, what comes back)
 * instead of the exact shape of each query. `startDate`/`endDate` are truncated to midnight UTC like
 * a `@db.Date` column. Transactions run the callback against the same store, without rollback.
 */

export const BANNER_MODEL = 'appBanner';
export const DISMISSAL_MODEL = 'appBannerDismissal';
export const TRAINER_MODEL = 'trainer';

const DATE_ONLY_FIELDS = Object.freeze(['startDate', 'endDate']);

const MODEL_DEFAULTS = Object.freeze({
  appBanner: Object.freeze({
    description: null,
    imageKey: null,
    linkUrl: null,
    ctaLabel: null,
    planTiers: Object.freeze([]),
    profiles: Object.freeze([]),
    startDate: null,
    endDate: null,
    isActive: true,
    deletedAt: null,
    createdById: null,
  }),
});

const RELATIONS = Object.freeze({
  appBanner: Object.freeze({
    dismissals: Object.freeze({ kind: 'many', model: DISMISSAL_MODEL, foreignKey: 'bannerId' }),
  }),
  appBannerDismissal: Object.freeze({
    banner: Object.freeze({ kind: 'one', model: BANNER_MODEL, foreignKey: 'bannerId' }),
  }),
  trainer: Object.freeze({}),
});

const UNIQUE_KEYS = Object.freeze({
  appBannerDismissal: Object.freeze([Object.freeze(['bannerId', 'userId'])]),
  trainer: Object.freeze([Object.freeze(['userId'])]),
});

const FIELD_OPERATORS = Object.freeze([
  'equals', 'not', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'has', 'hasSome', 'hasEvery', 'isEmpty', 'mode',
]);

// Error raised when the code under test uses something this stand-in does not model
function unsupported(what) {
  return new TypeError(`app-banner-world: ${what} is not modelled; extend test/helpers/app-banner-world.js`);
}

// Error with the Prisma code the real client would raise
function prismaError(code, message) {
  return Object.assign(new TypeError(message), { code });
}

// Whether the value is a plain object (not a Date, array or null)
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

// Comparable form of a scalar: dates become their epoch milliseconds
function comparable(value) {
  return value instanceof Date ? value.getTime() : value;
}

// Whether two values are equal, treating undefined as null and comparing arrays item by item
function sameValue(left, right) {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
  }
  return comparable(left ?? null) === comparable(right ?? null);
}

// Whether a condition object is a set of field operators rather than a nested filter
function isOperatorObject(condition) {
  return isPlainObject(condition) && Object.keys(condition).every((key) => FIELD_OPERATORS.includes(key));
}

// Whether a list operator (has, hasSome, hasEvery, isEmpty) holds for an array column
function matchesListOperator(value, operator, operand) {
  const list = Array.isArray(value) ? value : [];
  if (operator === 'has') return list.some((item) => sameValue(item, operand));
  if (operator === 'hasSome') return operand.some((wanted) => list.some((item) => sameValue(item, wanted)));
  if (operator === 'hasEvery') return operand.every((wanted) => list.some((item) => sameValue(item, wanted)));
  return (list.length === 0) === operand;
}

// Whether one field operator holds for the value
function matchesOperator(value, condition, operator) {
  const operand = condition[operator];
  if (operand === undefined || operator === 'mode') return true;
  if (['has', 'hasSome', 'hasEvery', 'isEmpty'].includes(operator)) return matchesListOperator(value, operator, operand);
  if (operator === 'equals') return sameValue(value, operand);
  if (operator === 'not') return !matchesField(value, operand);
  if (operator === 'in') return operand.some((item) => sameValue(value, item));
  if (operator === 'notIn') return !operand.some((item) => sameValue(value, item));
  if (value === null || value === undefined || operand === null) return false;
  if (operator === 'lt') return comparable(value) < comparable(normalizeOperand(operand));
  if (operator === 'lte') return comparable(value) <= comparable(normalizeOperand(operand));
  if (operator === 'gt') return comparable(value) > comparable(normalizeOperand(operand));
  return comparable(value) >= comparable(normalizeOperand(operand));
}

// Turns an ISO string operand into a Date so it compares with stored dates
function normalizeOperand(operand) {
  return typeof operand === 'string' && /^\d{4}-\d{2}-\d{2}/.test(operand) ? new Date(operand) : operand;
}

// Whether a scalar or list field satisfies a Prisma field condition
function matchesField(value, condition) {
  if (!isPlainObject(condition)) return sameValue(value, condition);
  if (!isOperatorObject(condition)) throw unsupported(`field filter ${JSON.stringify(condition)}`);
  return Object.keys(condition).every((operator) => matchesOperator(value, condition, operator));
}

// Whether the key is a compound unique selector such as bannerId_userId
function isCompoundKey(key, condition) {
  return key.includes('_') && isPlainObject(condition) && key.split('_').every((part) => part in condition);
}

// Rows related to a row through a relation descriptor
function relatedRows(store, relation, row) {
  if (relation.kind === 'one') return store.table(relation.model).filter((other) => other.id === row[relation.foreignKey]);
  return store.table(relation.model).filter((other) => other[relation.foreignKey] === row.id);
}

// Whether a relation filter holds for the row
function matchesRelation(store, relation, row, condition) {
  const rows = relatedRows(store, relation, row);
  if (relation.kind === 'one') {
    if (condition === null) return rows.length === 0;
    if ('is' in condition) return condition.is === null ? rows.length === 0 : Boolean(rows[0]) && matchesWhere(store, relation.model, rows[0], condition.is);
    if ('isNot' in condition) return !(Boolean(rows[0]) && matchesWhere(store, relation.model, rows[0], condition.isNot));
    return Boolean(rows[0]) && matchesWhere(store, relation.model, rows[0], condition);
  }
  return Object.entries(condition).every(([quantifier, where]) => {
    const hits = rows.filter((other) => matchesWhere(store, relation.model, other, where));
    if (quantifier === 'some') return hits.length > 0;
    if (quantifier === 'none') return hits.length === 0;
    if (quantifier === 'every') return hits.length === rows.length;
    throw unsupported(`relation quantifier ${quantifier}`);
  });
}

// Whether a row satisfies a Prisma where clause
function matchesWhere(store, model, row, where) {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (condition === undefined) return true;
    if (key === 'AND') return [].concat(condition).every((item) => matchesWhere(store, model, row, item));
    if (key === 'OR') return condition.some((item) => matchesWhere(store, model, row, item));
    if (key === 'NOT') return ![].concat(condition).some((item) => matchesWhere(store, model, row, item));
    const relation = RELATIONS[model]?.[key];
    if (relation) return matchesRelation(store, relation, row, condition);
    if (isCompoundKey(key, condition)) return matchesWhere(store, model, row, condition);
    return matchesField(row[key], condition);
  });
}

// Sorts rows by a Prisma orderBy (object or array of objects, scalar fields only)
function sortRows(rows, orderBy) {
  const entries = [].concat(orderBy ?? []).flatMap((item) => Object.entries(item));
  return [...rows].sort((left, right) => {
    for (const [field, order] of entries) {
      const a = comparable(left[field] ?? null);
      const b = comparable(right[field] ?? null);
      const direction = (isPlainObject(order) ? order.sort : order) === 'desc' ? -1 : 1;
      if (a !== b) return (a < b ? -1 : 1) * direction;
    }
    return 0;
  });
}

// Rows of a model after where, orderBy, skip and take
function queryRows(store, model, args = {}) {
  const filtered = store.table(model).filter((row) => matchesWhere(store, model, row, args.where));
  const sorted = sortRows(filtered, args.orderBy);
  const skipped = args.skip ? sorted.slice(args.skip) : sorted;
  return args.take === undefined ? skipped : skipped.slice(0, args.take);
}

// Copy of a row shaped by select or include, loading relations through the registry
function project(store, model, row, args = {}) {
  const picked = Object.entries(args.select ?? args.include ?? {}).filter(([, value]) => value);
  const base = args.select ? {} : copyRow(row);
  for (const [key, value] of picked) {
    const relation = RELATIONS[model]?.[key];
    if (!relation) {
      if (key === '_count') throw unsupported(`${model}._count`);
      base[key] = row[key] ?? null;
      continue;
    }
    const options = value === true ? {} : value;
    const rows = relatedRows(store, relation, row);
    const scoped = rows.filter((other) => matchesWhere(store, relation.model, other, options.where));
    const shaped = scoped.map((other) => project(store, relation.model, other, options));
    base[key] = relation.kind === 'many' ? shaped : shaped[0] ?? null;
  }
  return base;
}

// Detached copy of a row so callers cannot mutate the store by accident
function copyRow(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Array.isArray(value) ? [...value] : value]));
}

// Truncates a date-only value to midnight UTC, the way a @db.Date column stores it
function toDateOnly(value) {
  if (value === null || value === undefined) return value;
  const date = value instanceof Date ? value : new Date(value);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

// Applies a scalar update value, including the atomic number operations
function applyScalar(current, value) {
  if (!isPlainObject(value)) return value;
  if ('set' in value) return value.set;
  if ('increment' in value) return (current ?? 0) + value.increment;
  if ('decrement' in value) return (current ?? 0) - value.decrement;
  return value;
}

// Writes data into a row, resolving `connect` on to-one relations and truncating date-only fields
function assignData(store, model, row, data) {
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const relation = RELATIONS[model]?.[key];
    if (relation?.kind === 'one' && value?.connect) {
      row[relation.foreignKey] = value.connect.id;
    } else if (relation) {
      throw unsupported(`nested write on ${model}.${key}`);
    } else {
      const next = applyScalar(row[key], value);
      row[key] = DATE_ONLY_FIELDS.includes(key) ? toDateOnly(next) : next;
    }
  }
}

// Whether another row already holds one of the model's unique keys of the row
function violatesUnique(store, model, row) {
  return (UNIQUE_KEYS[model] ?? []).some((fields) =>
    store.table(model).some((other) => other !== row && fields.every((field) => sameValue(other[field], row[field]))),
  );
}

// Inserts a row with generated id, model defaults and timestamps, enforcing unique keys
function insertRow(store, model, data) {
  const now = store.clock();
  const row = { id: store.nextId(model), ...copyRow(MODEL_DEFAULTS[model] ?? {}), createdAt: now, updatedAt: now };
  assignData(store, model, row, data);
  if (violatesUnique(store, model, row)) throw prismaError('P2002', `Unique constraint failed on ${model}`);
  store.table(model).push(row);
  return row;
}

// Deletes the rows of a model matching the where clause and returns how many
function removeRows(store, model, where) {
  const rows = store.table(model);
  const kept = rows.filter((row) => !matchesWhere(store, model, row, where));
  const count = rows.length - kept.length;
  rows.splice(0, rows.length, ...kept);
  return count;
}

// First row matching a where clause, or a P2025 error
function requireRow(store, model, where) {
  const row = store.table(model).find((candidate) => matchesWhere(store, model, candidate, where));
  if (!row) throw prismaError('P2025', `No ${model} record found`);
  return row;
}

// Updates a row's data and bumps updatedAt
function updateRow(store, model, row, data) {
  assignData(store, model, row, data);
  row.updatedAt = store.clock();
  if (violatesUnique(store, model, row)) throw prismaError('P2002', `Unique constraint failed on ${model}`);
  return row;
}

// Result of an aggregate call supporting _max, _min and _count over scalar fields
function aggregateRows(store, model, args = {}) {
  const rows = queryRows(store, model, { where: args.where });
  const result = {};
  for (const [kind, fields] of Object.entries(args)) {
    if (kind === 'where') continue;
    if (kind === '_count') {
      result._count = fields === true ? rows.length : Object.fromEntries(Object.keys(fields).map((field) => [field, rows.length]));
      continue;
    }
    if (kind !== '_max' && kind !== '_min') throw unsupported(`aggregate ${kind}`);
    result[kind] = Object.fromEntries(Object.keys(fields).map((field) => {
      const values = rows.map((row) => row[field]).filter((value) => value !== null && value !== undefined);
      if (values.length === 0) return [field, null];
      const sorted = sortRows(values.map((value) => ({ value })), { value: kind === '_max' ? 'desc' : 'asc' });
      return [field, sorted[0].value];
    }));
  }
  return result;
}

// Prisma-like delegate of one model over the store
function createDelegate(store, model) {
  const first = (args) => queryRows(store, model, args)[0] ?? null;
  const shaped = (row, args) => (row ? project(store, model, row, args) : null);
  return {
    findUnique: async (args) => shaped(first(args), args),
    findFirst: async (args) => shaped(first(args), args),
    findUniqueOrThrow: async (args) => shaped(requireRow(store, model, args.where), args),
    findFirstOrThrow: async (args) => shaped(requireRow(store, model, args?.where), args),
    findMany: async (args) => queryRows(store, model, args).map((row) => project(store, model, row, args)),
    count: async (args) => queryRows(store, model, args).length,
    aggregate: async (args) => aggregateRows(store, model, args),
    create: async (args) => shaped(insertRow(store, model, args.data), args),
    createMany: async (args) => ({ count: [].concat(args.data).map((data) => insertRow(store, model, data)).length }),
    update: async (args) => shaped(updateRow(store, model, requireRow(store, model, args.where), args.data), args),
    updateMany: async (args) => {
      const rows = queryRows(store, model, { where: args.where });
      rows.forEach((row) => updateRow(store, model, row, args.data));
      return { count: rows.length };
    },
    upsert: async (args) => {
      const existing = first({ where: args.where });
      if (existing) return shaped(updateRow(store, model, existing, args.update ?? {}), args);
      return shaped(insertRow(store, model, args.create), args);
    },
    delete: async (args) => {
      const row = requireRow(store, model, args.where);
      removeRows(store, model, { id: row.id });
      return shaped(row, args);
    },
    deleteMany: async (args) => ({ count: removeRows(store, model, args?.where) }),
    groupBy: async () => {
      throw unsupported(`${model}.groupBy`);
    },
  };
}

// Row store with per-model tables, sequential ids and a settable clock for timestamps
function createStore() {
  const tables = new Map();
  const counters = new Map();
  let now = new Date('2026-01-01T00:00:00Z');
  return {
    table(model) {
      if (!tables.has(model)) tables.set(model, []);
      return tables.get(model);
    },
    nextId(model) {
      counters.set(model, (counters.get(model) ?? 0) + 1);
      return `${model}-${counters.get(model)}`;
    },
    clock: () => now,
    setClock(value) {
      now = value;
    },
  };
}

/**
 * Builds an empty world: `prisma` is the stand-in client, `seed(model, data)` inserts a row (explicit ids are kept) and `rows(model)` exposes the stored rows.
 *
 * @returns {{ prisma: object, seed: (model: string, data: object) => object, rows: (model: string) => object[], setClock: (now: Date) => void }}
 */
export function createBannerWorld() {
  const store = createStore();
  const delegates = new Map();
  let prisma = null;
  const methods = {
    $transaction: async (work) => (typeof work === 'function' ? work(prisma) : Promise.all(work)),
    $queryRaw: async () => {
      throw unsupported('$queryRaw');
    },
    $executeRaw: async () => {
      throw unsupported('$executeRaw');
    },
  };
  prisma = new Proxy(methods, {
    get(target, property) {
      if (typeof property !== 'string' || property === 'then') return undefined;
      if (property in target) return target[property];
      if (!delegates.has(property)) delegates.set(property, createDelegate(store, property));
      return delegates.get(property);
    },
  });
  return {
    prisma,
    seed: (model, data) => insertRow(store, model, data),
    rows: (model) => store.table(model),
    setClock: store.setClock,
  };
}
