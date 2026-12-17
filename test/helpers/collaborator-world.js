import { randomUUID } from 'node:crypto';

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
const LIST_OPERATORS = new Set(['has', 'hasSome', 'hasEvery', 'isEmpty']);
const TEXT_OPERATORS = new Set(['contains', 'startsWith', 'endsWith']);
const WRITE_METHODS = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
const UNIQUE_VIOLATION_CODE = 'P2002';
const NOT_FOUND_CODE = 'P2025';
const LIVE_COLLABORATION_STATUSES = new Set(['PENDING', 'ACTIVE']);
const LOCK_ROW = Object.freeze({ locked: true, acquired: true, pg_try_advisory_lock: true, pg_try_advisory_xact_lock: true });

// Describes a to-one relation: the related row whose `foreign` field equals this row's `local` field.
function one(model, local, foreign) {
  return { model, local, foreign, many: false };
}

// Describes a to-many relation: every related row whose `foreign` field equals this row's `local` field.
function many(model, local, foreign) {
  return { model, local, foreign, many: true };
}

// Relation names: TrainerCollaboration.ownerTrainer (alias owner), .collaboratorUser (alias collaborator), CollaboratorActivity.collaboration; billing rows (plans, subscriptions, payments) for the finance area.
const RELATIONS = {
  platformSubscription: {
    trainer: one('trainer', 'trainerId', 'id'),
    payments: many('platformSubscriptionPayment', 'id', 'subscriptionId'),
  },
  platformSubscriptionPayment: { subscription: one('platformSubscription', 'subscriptionId', 'id') },
  trainer: {
    user: one('user', 'userId', 'id'),
    platformSubscription: one('platformSubscription', 'id', 'trainerId'),
    students: many('trainerStudent', 'id', 'trainerId'),
    collaborations: many('trainerCollaboration', 'id', 'ownerTrainerId'),
  },
  trainerStudent: {
    trainer: one('trainer', 'trainerId', 'id'),
    student: one('user', 'studentId', 'id'),
  },
  user: {
    trainer: one('trainer', 'id', 'userId'),
    accounts: many('account', 'id', 'userId'),
    collaborations: many('trainerCollaboration', 'id', 'collaboratorUserId'),
    aiConversations: many('aiConversation', 'id', 'userId'),
  },
  account: { user: one('user', 'userId', 'id') },
  trainerCollaboration: {
    ownerTrainer: one('trainer', 'ownerTrainerId', 'id'),
    owner: one('trainer', 'ownerTrainerId', 'id'),
    collaboratorUser: one('user', 'collaboratorUserId', 'id'),
    collaborator: one('user', 'collaboratorUserId', 'id'),
    activities: many('collaboratorActivity', 'id', 'collaborationId'),
  },
  collaboratorActivity: {
    collaboration: one('trainerCollaboration', 'collaborationId', 'id'),
    ownerTrainer: one('trainer', 'ownerTrainerId', 'id'),
    actorUser: one('user', 'actorUserId', 'id'),
    actor: one('user', 'actorUserId', 'id'),
    student: one('user', 'studentId', 'id'),
  },
  aiConversation: {
    user: one('user', 'userId', 'id'),
    messages: many('aiMessage', 'id', 'conversationId'),
    collaboration: one('trainerCollaboration', 'collaborationId', 'id'),
  },
  aiMessage: { conversation: one('aiConversation', 'conversationId', 'id') },
  nutritionist: { user: one('user', 'userId', 'id') },
  subscriptionPlan: { subscriptions: many('studentSubscription', 'id', 'planId') },
  studentSubscription: {
    student: one('user', 'studentId', 'id'),
    plan: one('subscriptionPlan', 'planId', 'id'),
    payments: many('subscriptionPayment', 'id', 'subscriptionId'),
  },
  subscriptionPayment: { subscription: one('studentSubscription', 'subscriptionId', 'id') },
};

const UNIQUE_KEYS = {
  platformSubscription: [['trainerId'], ['asaasSubscriptionId']],
  trainerStudent: [['trainerId', 'studentId']],
  trainer: [['userId']],
  user: [['email']],
  trainerCollaboration: [['tokenHash']],
};

const COLUMN_DEFAULTS = {
  platformSubscription: {
    tier: 'FREE',
    status: 'ACTIVE',
    asaasCustomerId: null,
    asaasSubscriptionId: null,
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
    pendingUpgradePaymentId: null,
    cpfCnpj: null,
    upgradedFromTier: null,
    upgradedFromPrice: null,
    upgradePaymentIds: [],
  },
  trainerStudent: { activeOnPlan: true, lastWorkoutAt: null, currentPrLoad: null, currentPrAt: null },
  trainer: { deletedAt: null },
  user: { deletedAt: null, firstName: null, lastName: null, avatarUrl: null, roles: [], status: 'active' },
  account: { verifiedAt: null },
  trainerCollaboration: {
    collaboratorUserId: null,
    status: 'PENDING',
    permissions: {},
    tokenHash: null,
    sendCount: 1,
    acceptedAt: null,
    endedAt: null,
    lastActiveAt: null,
  },
  collaboratorActivity: {
    area: null,
    verb: null,
    routePattern: null,
    params: null,
    studentId: null,
    statusCode: null,
    event: null,
  },
  aiConversation: { title: null },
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

// Lowercases text so `mode: 'insensitive'` filters compare case-folded values.
function fold(value, mode) {
  return mode === 'insensitive' && typeof value === 'string' ? value.toLowerCase() : value;
}

// Evaluates a Prisma list operator (has, hasSome, hasEvery, isEmpty) against a list column.
function matchesListOperator(value, operator, expected) {
  const list = Array.isArray(value) ? value : [];
  if (operator === 'has') return list.some((item) => sameValue(item, expected));
  if (operator === 'hasSome') return expected.some((candidate) => list.some((item) => sameValue(item, candidate)));
  if (operator === 'hasEvery') return expected.every((candidate) => list.some((item) => sameValue(item, candidate)));
  return (list.length === 0) === expected;
}

// Tells whether a string field satisfies a contains/startsWith/endsWith filter, honouring `mode: 'insensitive'`.
function matchesText(value, operator, expected, mode) {
  if (typeof value !== 'string') return false;
  if (operator === 'contains') return fold(value, mode).includes(fold(expected, mode));
  if (operator === 'startsWith') return fold(value, mode).startsWith(fold(expected, mode));
  return fold(value, mode).endsWith(fold(expected, mode));
}

// Evaluates one Prisma filter operator against a field value.
function matchesOperator(value, operator, expected, filter) {
  const current = comparable(value) ?? null;
  if (operator === 'mode') return true;
  if (LIST_OPERATORS.has(operator)) return matchesListOperator(value, operator, expected);
  if (operator === 'equals') return sameValue(fold(value, filter.mode), fold(expected, filter.mode));
  if (operator === 'not') return !matchesCondition(value, expected);
  if (operator === 'in') return expected.some((candidate) => sameValue(fold(value, filter.mode), fold(candidate, filter.mode)));
  if (operator === 'notIn') return !expected.some((candidate) => sameValue(value, candidate));
  if (TEXT_OPERATORS.has(operator)) return matchesText(value, operator, expected, filter.mode);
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

// Tells whether an object is a scalar filter (only Prisma operators) rather than a nested Json/compound filter.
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

// Tells whether two collaboration rows clash on the partial unique index (owner, lower(email)) WHERE status IN (PENDING, ACTIVE).
function clashesOnLiveEmail(row, candidate) {
  return (
    LIVE_COLLABORATION_STATUSES.has(row.status) &&
    LIVE_COLLABORATION_STATUSES.has(candidate.status) &&
    sameValue(row.ownerTrainerId, candidate.ownerTrainerId) &&
    String(row.email ?? '').toLowerCase() === String(candidate.email ?? '').toLowerCase()
  );
}

// Answers the case-insensitive user lookup of src/helpers/email-lookup.js; every other raw query gets an advisory-lock row.
function answerRawQuery(users, strings, values) {
  const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
  if (/from\s+"?users"?/i.test(sql) && /lower\(\s*"?email"?\s*\)/i.test(sql)) {
    const wanted = String(values[0] ?? '').trim().toLowerCase();
    return users.filter((user) => String(user.email ?? '').toLowerCase() === wanted).slice(0, 1).map((user) => ({ id: user.id }));
  }
  return [LOCK_ROW];
}

/**
 * In-memory Prisma stand-in for the collaborators feature: UUID ids, where/orderBy/cursor/select/include, unique keys and the live-email index.
 * @param {object} [seed] - rows per model
 * @param {{ failingWrites?: string[] }} [options] - models whose writes reject (to simulate a failing insert)
 */
export function createCollaboratorWorld(seed = {}, { failingWrites = [] } = {}) {
  const tables = new Map();
  const failing = new Set(failingWrites);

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
      if (isPlainObject(condition) && !isScalarFilter(condition)) {
        if (isPlainObject(row[key])) return matchesWhere(model, row[key], condition);
        return matchesWhere(model, row, condition);
      }
      return matchesCondition(row[key], condition);
    });

  const sortRows = (model, rows, orderBy) => {
    const clauses = asList(orderBy ?? []).flatMap((clause) => Object.entries(clause));
    return [...rows].sort((left, right) => {
      for (const [key, spec] of clauses) {
        const direction = isPlainObject(spec) ? spec.sort : spec;
        const nulls = isPlainObject(spec) ? spec.nulls : undefined;
        const result = compareForSort(left[key], right[key], direction, nulls);
        if (result !== 0) return result;
      }
      return 0;
    });
  };

  const query = (model, { where, orderBy, skip, take, cursor } = {}) => {
    let rows = sortRows(model, tableOf(model).filter((row) => matchesWhere(model, row, where)), orderBy);
    if (cursor) {
      const start = rows.findIndex((row) => Object.entries(cursor).every(([key, value]) => sameValue(row[key], value)));
      rows = start === -1 ? [] : rows.slice(start);
    }
    const from = skip ?? 0;
    if (take !== undefined && take < 0) return rows.slice(Math.max(0, rows.length + take - from), rows.length - from);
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
    const output = select ? {} : structuredClone(row);
    for (const [key, value] of Object.entries(select ?? include ?? {})) {
      if (!value) continue;
      const relation = relationOf(model, key);
      if (key === '_count') output._count = countRelations(model, row, value);
      else if (relation) output[key] = loadRelation(relation, row, value);
      else output[key] = structuredClone(row[key] ?? null);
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
    if (model === 'trainerCollaboration' && tableOf(model).some((row) => row !== ignoredRow && clashesOnLiveEmail(row, candidate))) {
      throw uniqueViolation(model, ['ownerTrainerId', 'email']);
    }
  };

  const insert = (model, data) => {
    const nested = Object.keys(data).filter((key) => relationOf(model, key));
    if (nested.length > 0) throw new Error(`collaborator world: nested write on ${model}.${nested.join(',')} is not supported`);
    const now = new Date();
    const row = {
      id: randomUUID(),
      ...structuredClone(COLUMN_DEFAULTS[model] ?? {}),
      createdAt: now,
      updatedAt: now,
      ...(model === 'trainerCollaboration' ? { invitedAt: now, lastSentAt: now } : {}),
      ...structuredClone(data),
    };
    assertUnique(model, row);
    tableOf(model).push(row);
    return row;
  };

  const applyData = (model, row, data) => {
    const next = { ...row };
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (relationOf(model, key)) throw new Error(`collaborator world: nested write on ${model}.${key} is not supported`);
      if (isPlainObject(value) && 'set' in value) next[key] = value.set;
      else if (isPlainObject(value) && 'push' in value) next[key] = [...(row[key] ?? []), ...asList(value.push)];
      else if (isPlainObject(value) && 'increment' in value) next[key] = (row[key] ?? 0) + value.increment;
      else if (isPlainObject(value) && 'decrement' in value) next[key] = (row[key] ?? 0) - value.decrement;
      else next[key] = structuredClone(value);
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
    if (_sum) output._sum = reduceField(_sum, (total, value) => (Number(total) + Number(value)).toFixed(2));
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
    const methods = {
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
    if (!failing.has(model)) return methods;
    const rejectWrite = async () => {
      throw new Error(`collaborator world: simulated write failure on ${model}`);
    };
    return Object.fromEntries(Object.entries(methods).map(([name, fn]) => [name, WRITE_METHODS.has(name) ? rejectWrite : fn]));
  };

  const models = new Map();
  const client = {
    $queryRaw: async (strings, ...values) => answerRawQuery(tableOf('user'), strings, values),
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
    rows: (model, where = {}) => query(model, { where }).map((row) => structuredClone(row)),
    row: (model, where = {}) => {
      const [found] = query(model, { where });
      return found ? structuredClone(found) : null;
    },
  };
}
