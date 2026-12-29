const FILTER_OPERATORS = new Set([
  'equals',
  'not',
  'in',
  'notIn',
  'lt',
  'lte',
  'gt',
  'gte',
  'contains',
  'startsWith',
  'endsWith',
  'mode',
  'has',
  'hasSome',
  'hasEvery',
  'isEmpty',
]);
const UNIQUE_VIOLATION_CODE = 'P2002';
const NOT_FOUND_CODE = 'P2025';

// Describes a to-one relation: the related row whose `foreign` field equals this row's `local` field.
function one(model, local, foreign) {
  return { model, local, foreign, many: false };
}

// Describes a to-many relation: every related row whose `foreign` field equals this row's `local` field.
function many(model, local, foreign) {
  return { model, local, foreign, many: true };
}

const RELATIONS = {
  platformSubscription: {
    trainer: one('trainer', 'trainerId', 'id'),
    payments: many('platformSubscriptionPayment', 'id', 'subscriptionId'),
  },
  platformSubscriptionPayment: {
    subscription: one('platformSubscription', 'subscriptionId', 'id'),
  },
  platformBillingNotification: {
    trainer: one('trainer', 'trainerId', 'id'),
  },
  trainer: {
    user: one('user', 'userId', 'id'),
    platformSubscription: one('platformSubscription', 'id', 'trainerId'),
    students: many('trainerStudent', 'id', 'trainerId'),
  },
  trainerStudent: {
    trainer: one('trainer', 'trainerId', 'id'),
    student: one('user', 'studentId', 'id'),
  },
  user: {
    trainer: one('trainer', 'id', 'userId'),
  },
};

const UNIQUE_KEYS = {
  platformSubscription: [['trainerId'], ['asaasSubscriptionId'], ['stripeSubscriptionId']],
  platformSubscriptionPayment: [['asaasPaymentId'], ['stripeInvoiceId']],
  stripeWebhookEvent: [['id']],
  platformBillingNotification: [['trainerId', 'event', 'reference']],
  trainerStudent: [['trainerId', 'studentId']],
  trainer: [['userId']],
};

const COLUMN_DEFAULTS = {
  platformSubscription: {
    tier: 'FREE',
    status: 'ACTIVE',
    asaasCustomerId: null,
    asaasSubscriptionId: null,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripeCheckoutSessionId: null,
    stripePendingInvoiceId: null,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    trialEndsAt: null,
    pastDueSince: null,
    checkoutPendingSince: null,
    billingCycle: null,
    priceAmount: null,
    founderPricing: false,
    founderEligibleUntil: null,
    pendingTier: null,
    cpfCnpj: null,
    upgradedFromTier: null,
    upgradedFromPrice: null,
    upgradePaymentIds: [],
  },
  platformSubscriptionPayment: {
    asaasPaymentId: null,
    stripeInvoiceId: null,
    stripePaymentIntentId: null,
    status: 'PENDING',
    paidAt: null,
  },
  trainerStudent: { activeOnPlan: true, lastWorkoutAt: null, currentPrLoad: null, currentPrAt: null },
  trainer: { deletedAt: null },
  user: { deletedAt: null, firstName: null, lastName: null, roles: [] },
};

// Tells whether a value is a plain object (not a Date, an array or null).
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);
}

// Reduces Dates to their epoch so they compare by instant, leaving every other value untouched.
function comparable(value) {
  return value instanceof Date ? value.getTime() : value;
}

// Tells whether two values are equal, treating undefined as null, Dates by instant and lists element by element.
function sameValue(left, right) {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
  }
  return (comparable(left) ?? null) === (comparable(right) ?? null);
}

// Evaluates a Prisma list operator (has, hasSome, hasEvery, isEmpty) against a list column.
function matchesListOperator(value, operator, expected) {
  const list = Array.isArray(value) ? value : [];
  if (operator === 'has') return list.some((item) => sameValue(item, expected));
  if (operator === 'hasSome') return expected.some((candidate) => list.some((item) => sameValue(item, candidate)));
  if (operator === 'hasEvery') return expected.every((candidate) => list.some((item) => sameValue(item, candidate)));
  return (list.length === 0) === expected;
}

const LIST_OPERATORS = new Set(['has', 'hasSome', 'hasEvery', 'isEmpty']);

// Tells whether a string field satisfies a contains/startsWith/endsWith filter, honouring `mode: 'insensitive'`.
function matchesText(value, operator, expected, mode) {
  if (typeof value !== 'string') return false;
  const fold = (text) => (mode === 'insensitive' ? text.toLowerCase() : text);
  if (operator === 'contains') return fold(value).includes(fold(expected));
  if (operator === 'startsWith') return fold(value).startsWith(fold(expected));
  return fold(value).endsWith(fold(expected));
}

// Evaluates one Prisma filter operator against a field value.
function matchesOperator(value, operator, expected, filter) {
  const current = comparable(value) ?? null;
  if (operator === 'mode') return true;
  if (LIST_OPERATORS.has(operator)) return matchesListOperator(value, operator, expected);
  if (operator === 'equals') return sameValue(value, expected);
  if (operator === 'not') return !matchesCondition(value, expected);
  if (operator === 'in') return expected.some((candidate) => sameValue(value, candidate));
  if (operator === 'notIn') return !expected.some((candidate) => sameValue(value, candidate));
  if (operator === 'contains' || operator === 'startsWith' || operator === 'endsWith') {
    return matchesText(value, operator, expected, filter.mode);
  }
  if (current === null) return false;
  if (operator === 'lt') return current < comparable(expected);
  if (operator === 'lte') return current <= comparable(expected);
  if (operator === 'gt') return current > comparable(expected);
  return current >= comparable(expected);
}

// Tells whether a field value satisfies a Prisma scalar condition (literal, null or operator object).
function matchesCondition(value, condition) {
  if (!isPlainObject(condition)) return sameValue(value, condition);
  return Object.entries(condition).every(([operator, expected]) => matchesOperator(value, operator, expected, condition));
}

// Tells whether an object is a scalar filter (only Prisma operators) rather than a compound unique key.
function isScalarFilter(value) {
  return Object.keys(value).every((key) => FILTER_OPERATORS.has(key));
}

// Wraps a single where object or a list of them into a list.
function asList(value) {
  return Array.isArray(value) ? value : [value];
}

// Builds the error Prisma raises on a unique constraint violation.
function uniqueViolation(model, fields) {
  return Object.assign(new Error(`Unique constraint failed on ${model} (${fields.join(', ')})`), {
    code: UNIQUE_VIOLATION_CODE,
    meta: { target: fields },
  });
}

// Builds the error Prisma raises when the row of an update or delete does not exist.
function notFound(model) {
  return Object.assign(new Error(`No ${model} record found`), { code: NOT_FOUND_CODE });
}

// Orders two values the way PostgreSQL does: NULLs last ascending, first descending, unless `nulls` says otherwise.
function compareForSort(left, right, direction, nulls) {
  const a = comparable(left) ?? null;
  const b = comparable(right) ?? null;
  if (a === null || b === null) {
    if (a === b) return 0;
    const nullsFirst = nulls ? nulls === 'first' : direction === 'desc';
    return (a === null) === nullsFirst ? -1 : 1;
  }
  if (a === b) return 0;
  const ascending = a < b ? -1 : 1;
  return direction === 'desc' ? -ascending : ascending;
}

// In-memory Prisma stand-in: where, orderBy (PostgreSQL NULL order), select/include and the billing unique keys are really evaluated; any model name works.
export function createBillingWorld(seed = {}) {
  const tables = new Map();
  let sequence = 0;

  const tableOf = (model) => {
    if (!tables.has(model)) tables.set(model, []);
    return tables.get(model);
  };
  const relationOf = (model, key) => RELATIONS[model]?.[key] ?? null;
  const relatedRows = (relation, row) =>
    tableOf(relation.model).filter((candidate) => sameValue(candidate[relation.foreign], row[relation.local]));

  const matchesRelation = (relation, row, condition) => {
    const related = relatedRows(relation, row);
    const matching = (where) => related.filter((candidate) => matchesWhere(relation.model, candidate, where));
    if (relation.many) {
      return Object.entries(condition).every(([quantifier, where]) => {
        if (quantifier === 'some') return matching(where).length > 0;
        if (quantifier === 'none') return matching(where).length === 0;
        return matching(where).length === related.length;
      });
    }
    if (condition === null) return related.length === 0;
    if ('is' in condition || 'isNot' in condition) {
      const isOk = !('is' in condition) || (condition.is === null ? related.length === 0 : matching(condition.is).length > 0);
      const isNotOk =
        !('isNot' in condition) || (condition.isNot === null ? related.length > 0 : matching(condition.isNot).length === 0);
      return isOk && isNotOk;
    }
    return matching(condition).length > 0;
  };

  const matchesWhere = (model, row, where = {}) =>
    Object.entries(where ?? {}).every(([key, condition]) => {
      if (condition === undefined) return true;
      if (key === 'AND') return asList(condition).every((branch) => matchesWhere(model, row, branch));
      if (key === 'OR') return condition.some((branch) => matchesWhere(model, row, branch));
      if (key === 'NOT') return !asList(condition).some((branch) => matchesWhere(model, row, branch));
      const relation = relationOf(model, key);
      if (relation) return matchesRelation(relation, row, condition);
      if (isPlainObject(condition) && !isScalarFilter(condition)) return matchesWhere(model, row, condition);
      return matchesCondition(row[key], condition);
    });

  const sortRows = (model, rows, orderBy) => {
    const clauses = asList(orderBy ?? []).flatMap((clause) => Object.entries(clause));
    const valueAt = (row, key, spec) => {
      const relation = relationOf(model, key);
      if (!relation) return { value: row[key], spec };
      const [nestedKey, nestedSpec] = Object.entries(spec)[0];
      return { value: relatedRows(relation, row)[0]?.[nestedKey], spec: nestedSpec };
    };
    return [...rows].sort((left, right) => {
      for (const [key, rawSpec] of clauses) {
        const a = valueAt(left, key, rawSpec);
        const b = valueAt(right, key, rawSpec);
        const direction = isPlainObject(a.spec) ? a.spec.sort : a.spec;
        const nulls = isPlainObject(a.spec) ? a.spec.nulls : undefined;
        const result = compareForSort(a.value, b.value, direction, nulls);
        if (result !== 0) return result;
      }
      return 0;
    });
  };

  const query = (model, { where, orderBy, skip, take } = {}) => {
    const rows = sortRows(model, tableOf(model).filter((row) => matchesWhere(model, row, where)), orderBy);
    const from = skip ?? 0;
    return take === undefined ? rows.slice(from) : rows.slice(from, from + take);
  };

  const loadRelation = (relation, row, args) => {
    const options = args === true ? {} : args;
    const rows = query(relation.model, {
      where: { AND: [{ [relation.foreign]: row[relation.local] ?? null }, options.where ?? {}] },
      orderBy: options.orderBy,
      take: options.take,
      skip: options.skip,
    });
    const projected = rows.map((related) => project(relation.model, related, options));
    return relation.many ? projected : projected[0] ?? null;
  };

  const countRelations = (model, row, args) => {
    const shape = args === true ? {} : args.select ?? {};
    return Object.fromEntries(
      Object.entries(shape).map(([key, value]) => {
        const relation = relationOf(model, key);
        const where = value === true ? {} : value.where ?? {};
        return [key, relatedRows(relation, row).filter((related) => matchesWhere(relation.model, related, where)).length];
      }),
    );
  };

  const project = (model, row, { select, include } = {}) => {
    if (!row) return null;
    const output = select ? {} : { ...row };
    for (const [key, value] of Object.entries(select ?? include ?? {})) {
      if (!value) continue;
      const relation = relationOf(model, key);
      if (key === '_count') output._count = countRelations(model, row, value);
      else if (relation) output[key] = loadRelation(relation, row, value);
      else output[key] = row[key] ?? null;
    }
    return output;
  };

  const assertUnique = (model, candidate, ignoredRow = null) => {
    for (const fields of UNIQUE_KEYS[model] ?? []) {
      if (fields.some((field) => (candidate[field] ?? null) === null)) continue;
      const clash = tableOf(model).some(
        (row) => row !== ignoredRow && fields.every((field) => sameValue(row[field], candidate[field])),
      );
      if (clash) throw uniqueViolation(model, fields);
    }
  };

  const insert = (model, data) => {
    const nested = Object.keys(data).filter((key) => relationOf(model, key));
    if (nested.length > 0) throw new Error(`billing world: nested write on ${model}.${nested.join(',')} is not supported`);
    sequence += 1;
    const now = new Date();
    const row = {
      id: `${model}-${sequence}`,
      ...structuredClone(COLUMN_DEFAULTS[model] ?? {}),
      createdAt: now,
      updatedAt: now,
      ...data,
    };
    assertUnique(model, row);
    tableOf(model).push(row);
    return row;
  };

  const applyData = (model, row, data) => {
    const next = { ...row };
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (relationOf(model, key)) throw new Error(`billing world: nested write on ${model}.${key} is not supported`);
      if (isPlainObject(value) && 'set' in value) next[key] = value.set;
      else if (isPlainObject(value) && 'push' in value) next[key] = [...(row[key] ?? []), ...asList(value.push)];
      else if (isPlainObject(value) && 'increment' in value) next[key] = (row[key] ?? 0) + value.increment;
      else if (isPlainObject(value) && 'decrement' in value) next[key] = (row[key] ?? 0) - value.decrement;
      else next[key] = value;
    }
    next.updatedAt = new Date();
    assertUnique(model, next, row);
    Object.assign(row, next);
    return row;
  };

  const aggregateRows = (rows, { _count, _max, _min, _sum }) => {
    const output = {};
    const reduceField = (shape, reducer) =>
      Object.fromEntries(
        Object.keys(shape).map((field) => {
          const values = rows.map((row) => row[field]).filter((value) => (value ?? null) !== null);
          return [field, values.length === 0 ? null : values.reduce(reducer)];
        }),
      );
    if (_count === true) output._count = rows.length;
    else if (_count) output._count = Object.fromEntries(Object.keys(_count).map((field) => [field, rows.length]));
    if (_max) output._max = reduceField(_max, (best, value) => (comparable(value) > comparable(best) ? value : best));
    if (_min) output._min = reduceField(_min, (best, value) => (comparable(value) < comparable(best) ? value : best));
    if (_sum) output._sum = reduceField(_sum, (total, value) => Number(total) + Number(value));
    return output;
  };

  const groupRows = (model, args) => {
    const groups = new Map();
    for (const row of query(model, { where: args.where })) {
      const key = JSON.stringify(asList(args.by).map((field) => comparable(row[field]) ?? null));
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return [...groups.values()].map((rows) => ({
      ...Object.fromEntries(asList(args.by).map((field) => [field, rows[0][field] ?? null])),
      ...aggregateRows(rows, args),
    }));
  };

  const makeModel = (model) => {
    const first = (args) => query(model, { ...args, take: 1 })[0] ?? null;
    const required = (row) => {
      if (!row) throw notFound(model);
      return row;
    };
    return {
      findMany: async (args = {}) => query(model, args).map((row) => project(model, row, args)),
      findFirst: async (args = {}) => project(model, first(args), args),
      findUnique: async (args) => project(model, first({ where: args.where }), args),
      findFirstOrThrow: async (args = {}) => project(model, required(first(args)), args),
      findUniqueOrThrow: async (args) => project(model, required(first({ where: args.where })), args),
      count: async (args = {}) => query(model, { where: args.where }).length,
      create: async (args) => project(model, insert(model, args.data), args),
      createMany: async ({ data, skipDuplicates = false }) => {
        let count = 0;
        for (const item of asList(data)) {
          try {
            insert(model, item);
            count += 1;
          } catch (error) {
            if (!skipDuplicates || error.code !== UNIQUE_VIOLATION_CODE) throw error;
          }
        }
        return { count };
      },
      update: async (args) => project(model, applyData(model, required(first({ where: args.where })), args.data), args),
      updateMany: async ({ where, data }) => ({
        count: query(model, { where }).map((row) => applyData(model, row, data)).length,
      }),
      upsert: async (args) => {
        const existing = first({ where: args.where });
        const row = existing ? applyData(model, existing, args.update) : insert(model, args.create);
        return project(model, row, args);
      },
      delete: async (args) => {
        const row = required(first({ where: args.where }));
        tableOf(model).splice(tableOf(model).indexOf(row), 1);
        return project(model, row, args);
      },
      deleteMany: async ({ where } = {}) => {
        const doomed = query(model, { where });
        tables.set(model, tableOf(model).filter((row) => !doomed.includes(row)));
        return { count: doomed.length };
      },
      aggregate: async (args = {}) => aggregateRows(query(model, { where: args.where }), args),
      groupBy: async (args) => groupRows(model, args),
    };
  };

  const models = new Map();
  const rawQueryResult = [{ locked: true, acquired: true, pg_try_advisory_lock: true, pg_try_advisory_xact_lock: true }];
  const client = {
    $queryRaw: async () => rawQueryResult,
    $executeRaw: async () => 1,
    $transaction: async (work) => (typeof work === 'function' ? work(prisma) : Promise.all(work)),
  };
  const prisma = new Proxy(client, {
    get(target, property) {
      if (typeof property !== 'string' || property in target || property === 'then') return target[property];
      if (!models.has(property)) models.set(property, makeModel(property));
      return models.get(property);
    },
  });

  for (const [model, rows] of Object.entries(seed)) rows.forEach((row) => insert(model, row));

  return {
    prisma,
    insert,
    rows: (model, where = {}) => query(model, { where }).map((row) => ({ ...row })),
    row: (model, where = {}) => {
      const [found] = query(model, { where });
      return found ? { ...found } : null;
    },
  };
}
