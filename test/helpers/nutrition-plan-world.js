import { randomUUID } from 'node:crypto';

const FOREIGN_KEY_VIOLATION_CODE = 'P2003';
const UNIQUE_VIOLATION_CODE = 'P2002';
const NOT_FOUND_CODE = 'P2025';
const ROOT_SCOPE = 'root';
const DB_NOW = new Date('2026-12-28T12:00:00.000Z');
const WRITE_METHODS = new Set(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
const SCALAR_OPERATORS = new Set(['equals', 'not', 'in', 'notIn', 'lt', 'lte', 'gt', 'gte']);

// Describes a to-one relation: the related row whose `foreign` field equals this row's `local` field.
function one(model, local, foreign, onDelete = null) {
  return { model, local, foreign, many: false, onDelete };
}

// Describes a to-many relation: every related row whose `foreign` field equals this row's `local` field.
function many(model, local, foreign, onDelete = null) {
  return { model, local, foreign, many: true, onDelete };
}

// Relations of the plan tree (schema.prisma DietProtocol..DietItemSubstitute) with their onDelete rule on the child side.
const RELATIONS = {
  nutritionist: { user: one('user', 'userId', 'id') },
  dietProtocol: {
    meals: many('dietMeal', 'id', 'dietProtocolId', 'cascade'),
    nutritionist: one('nutritionist', 'nutritionistId', 'id'),
  },
  dietMeal: {
    protocol: one('dietProtocol', 'dietProtocolId', 'id'),
    options: many('dietMealOption', 'id', 'mealId', 'cascade'),
  },
  dietMealOption: {
    meal: one('dietMeal', 'mealId', 'id'),
    items: many('dietFoodItem', 'id', 'dietMealOptionId', 'cascade'),
  },
  dietFoodItem: {
    option: one('dietMealOption', 'dietMealOptionId', 'id'),
    food: one('food', 'foodId', 'id'),
    substitutes: many('dietItemSubstitute', 'id', 'dietFoodItemId', 'cascade'),
  },
  dietItemSubstitute: {
    item: one('dietFoodItem', 'dietFoodItemId', 'id'),
    food: one('food', 'foodId', 'id'),
  },
  food: {
    items: many('dietFoodItem', 'id', 'foodId', 'setNull'),
    substitutes: many('dietItemSubstitute', 'id', 'foodId', 'setNull'),
  },
};

// Required parents of each child row (foreign key column -> parent model), checked on every insert and update.
const FOREIGN_KEYS = {
  dietMeal: { dietProtocolId: 'dietProtocol' },
  dietMealOption: { mealId: 'dietMeal' },
  dietFoodItem: { dietMealOptionId: 'dietMealOption', foodId: 'food' },
  dietItemSubstitute: { dietFoodItemId: 'dietFoodItem', foodId: 'food' },
};

const UNIQUE_KEYS = {
  dietMealOption: [['mealId', 'position']],
};

const COLUMN_DEFAULTS = {
  dietProtocol: { status: 'draft', version: 0, publishedAt: null, firstPublishedAt: null, publishedSnapshot: null, hasUnpublishedChanges: false },
  dietMeal: { tip: null },
  dietFoodItem: { foodId: null, householdMeasure: null, unit: 'g', swapBasis: 'protein' },
  dietItemSubstitute: { foodId: null, householdMeasure: null },
};

// Tells whether a value is a plain object or array (safe to deep-copy), not a Date or a Decimal instance.
function isPlainData(value) {
  if (Array.isArray(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Tells whether a value is a plain object (where/data clauses), not an array, Date or Decimal.
function isPlainObject(value) {
  return isPlainData(value) && !Array.isArray(value);
}

// Deep-copies JSON-like values and Dates; class instances (Prisma Decimal) are kept as they are.
function cloneValue(value) {
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)]));
  return value;
}

// Reduces Dates and Decimals to comparable primitives.
function comparable(value) {
  if (value instanceof Date) return value.getTime();
  if (value !== null && typeof value === 'object' && typeof value.toNumber === 'function') return value.toNumber();
  return value ?? null;
}

// Tells whether two scalar values are equal (undefined as null, Dates by instant).
function sameValue(left, right) {
  return comparable(left) === comparable(right);
}

// Wraps a single value or a list into a list.
function asList(value) {
  return Array.isArray(value) ? value : [value];
}

// Builds a Prisma-like error with a code.
function prismaError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Evaluates one scalar operator against a field value.
function matchesOperator(value, operator, expected) {
  const current = comparable(value);
  if (operator === 'equals') return sameValue(value, expected);
  if (operator === 'not') return !matchesCondition(value, expected);
  if (operator === 'in') return expected.some((candidate) => sameValue(value, candidate));
  if (operator === 'notIn') return !expected.some((candidate) => sameValue(value, candidate));
  if (current === null) return false;
  if (operator === 'lt') return current < comparable(expected);
  if (operator === 'lte') return current <= comparable(expected);
  if (operator === 'gt') return current > comparable(expected);
  return current >= comparable(expected);
}

// Tells whether a field value satisfies a literal, null or operator-object condition.
function matchesCondition(value, condition) {
  if (!isPlainObject(condition)) return sameValue(value, condition);
  return Object.entries(condition).every(([operator, expected]) => matchesOperator(value, operator, expected));
}

// Tells whether an object holds only scalar operators.
function isScalarFilter(value) {
  return Object.keys(value).every((key) => SCALAR_OPERATORS.has(key));
}

// Orders two values like PostgreSQL (NULLs last ascending).
function compareForSort(left, right, direction) {
  const a = comparable(left);
  const b = comparable(right);
  if (a === b) return 0;
  if (a === null) return direction === 'desc' ? -1 : 1;
  if (b === null) return direction === 'desc' ? 1 : -1;
  const ascending = a < b ? -1 : 1;
  return direction === 'desc' ? -ascending : ascending;
}

/**
 * In-memory Prisma for the plan tree (nested writes, cascades, FKs, rollback, call log); unordered reads come back reversed and default createdAt is one instant.
 * @param {object} [seed] - rows per model (inserted without foreign key checks, in the given order)
 */
export function createNutritionPlanWorld(seed = {}) {
  let tables = new Map();
  const log = [];
  const failingInserts = new Set();
  let txSequence = 0;

  const tableOf = (model) => {
    if (!tables.has(model)) tables.set(model, []);
    return tables.get(model);
  };
  const relationOf = (model, key) => RELATIONS[model]?.[key] ?? null;
  const relatedRows = (relation, row) =>
    tableOf(relation.model).filter((candidate) => sameValue(candidate[relation.foreign], row[relation.local]) && row[relation.local] != null);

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
    if ('is' in condition) return condition.is === null ? related.length === 0 : matching(condition.is).length > 0;
    if ('isNot' in condition) return condition.isNot === null ? related.length > 0 : matching(condition.isNot).length === 0;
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

  const sortRows = (rows, orderBy) => {
    const clauses = asList(orderBy ?? []).flatMap((clause) => Object.entries(clause));
    if (clauses.length === 0) return [...rows].reverse();
    return [...rows].sort((left, right) => {
      for (const [key, direction] of clauses) {
        const result = compareForSort(left[key], right[key], direction);
        if (result !== 0) return result;
      }
      return 0;
    });
  };

  const query = (model, { where, orderBy, skip, take } = {}) => {
    const rows = sortRows(tableOf(model).filter((row) => matchesWhere(model, row, where)), orderBy);
    const from = skip ?? 0;
    return take === undefined ? rows.slice(from) : rows.slice(from, from + take);
  };

  const project = (model, row, { select, include } = {}) => {
    if (!row) return null;
    const output = select ? {} : cloneValue(row);
    for (const [key, value] of Object.entries(select ?? include ?? {})) {
      if (!value) continue;
      const relation = relationOf(model, key);
      if (!relation) {
        output[key] = cloneValue(row[key] ?? null);
        continue;
      }
      const options = value === true ? {} : value;
      const rows = sortRows(
        relatedRows(relation, row).filter((related) => matchesWhere(relation.model, related, options.where)),
        options.orderBy,
      ).map((related) => project(relation.model, related, options));
      output[key] = relation.many ? rows : rows[0] ?? null;
    }
    return output;
  };

  const assertForeignKeys = (model, row) => {
    for (const [column, parentModel] of Object.entries(FOREIGN_KEYS[model] ?? {})) {
      if (row[column] == null) continue;
      if (!tableOf(parentModel).some((parent) => sameValue(parent.id, row[column]))) {
        throw prismaError(FOREIGN_KEY_VIOLATION_CODE, `Foreign key constraint violated: ${model}.${column} -> ${parentModel} (${row[column]})`);
      }
    }
  };

  const assertUnique = (model, candidate, ignoredRow = null) => {
    if (tableOf(model).some((row) => row !== ignoredRow && sameValue(row.id, candidate.id))) {
      throw prismaError(UNIQUE_VIOLATION_CODE, `Unique constraint failed on ${model} (id ${candidate.id})`);
    }
    for (const fields of UNIQUE_KEYS[model] ?? []) {
      const clash = tableOf(model).some((row) => row !== ignoredRow && fields.every((field) => sameValue(row[field], candidate[field])));
      if (clash) throw prismaError(UNIQUE_VIOLATION_CODE, `Unique constraint failed on ${model} (${fields.join(', ')})`);
    }
  };

  const splitData = (model, data) => {
    const scalars = {};
    const nested = [];
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const relation = relationOf(model, key);
      if (relation) nested.push([relation, value]);
      else scalars[key] = cloneValue(value);
    }
    return { scalars, nested };
  };

  const connectToOne = (relation, value, scalars) => {
    if (value.connect) scalars[relation.local] = value.connect[relation.foreign];
    else throw new Error(`nutrition plan world: unsupported to-one nested write ${JSON.stringify(Object.keys(value))}`);
  };

  const insert = (model, data, { checked = true } = {}) => {
    if (failingInserts.has(model)) throw new Error(`nutrition plan world: simulated insert failure on ${model}`);
    const { scalars, nested } = splitData(model, data);
    nested.filter(([relation]) => !relation.many).forEach(([relation, value]) => connectToOne(relation, value, scalars));
    const row = { id: randomUUID(), ...cloneValue(COLUMN_DEFAULTS[model] ?? {}), createdAt: DB_NOW, ...scalars };
    if (checked) assertForeignKeys(model, row);
    assertUnique(model, row);
    tableOf(model).push(row);
    nested.filter(([relation]) => relation.many).forEach(([relation, value]) => applyToMany(relation, row, value, { checked }));
    return row;
  };

  const removeRows = (model, doomed) => {
    for (const row of doomed) {
      for (const relation of Object.values(RELATIONS[model] ?? {})) {
        if (!relation.many) continue;
        const children = relatedRows(relation, row);
        if (relation.onDelete === 'cascade') removeRows(relation.model, children);
        if (relation.onDelete === 'setNull') children.forEach((child) => Object.assign(child, { [relation.foreign]: null }));
      }
    }
    tables.set(model, tableOf(model).filter((row) => !doomed.includes(row)));
  };

  const applyToMany = (relation, parent, value, options) => {
    const link = { [relation.foreign]: parent[relation.local] };
    for (const [operation, payload] of Object.entries(value)) {
      if (operation === 'create') asList(payload).forEach((child) => insert(relation.model, { ...child, ...link }, options));
      else if (operation === 'createMany') asList(payload.data).forEach((child) => insert(relation.model, { ...child, ...link }, options));
      else if (operation === 'deleteMany') {
        const scoped = relatedRows(relation, parent).filter((child) => asList(payload === true ? {} : payload).some((where) => matchesWhere(relation.model, child, where)));
        removeRows(relation.model, scoped);
      } else throw new Error(`nutrition plan world: unsupported nested write ${operation} on ${relation.model}`);
    }
  };

  const applyData = (model, row, data) => {
    const { scalars, nested } = splitData(model, data);
    const next = { ...row };
    for (const [key, value] of Object.entries(scalars)) {
      if (isPlainObject(value) && 'set' in value) next[key] = value.set;
      else if (isPlainObject(value) && 'increment' in value) next[key] = (row[key] ?? 0) + value.increment;
      else if (isPlainObject(value) && 'decrement' in value) next[key] = (row[key] ?? 0) - value.decrement;
      else next[key] = value;
    }
    nested.filter(([relation]) => !relation.many).forEach(([relation, value]) => connectToOne(relation, value, next));
    assertForeignKeys(model, next);
    assertUnique(model, next, row);
    Object.assign(row, next);
    nested.filter(([relation]) => relation.many).forEach(([relation, value]) => applyToMany(relation, row, value, { checked: true }));
    return row;
  };

  const makeModel = (model, scope) => {
    const first = (args) => query(model, { ...args, take: 1 })[0] ?? null;
    const required = (row) => {
      if (!row) throw prismaError(NOT_FOUND_CODE, `No ${model} record found`);
      return row;
    };
    const methods = {
      findMany: (args = {}) => query(model, args).map((row) => project(model, row, args)),
      findFirst: (args = {}) => project(model, first(args), args),
      findUnique: (args) => project(model, first({ where: args.where }), args),
      findFirstOrThrow: (args = {}) => project(model, required(first(args)), args),
      findUniqueOrThrow: (args) => project(model, required(first({ where: args.where })), args),
      count: (args = {}) => query(model, { where: args.where }).length,
      create: (args) => project(model, insert(model, args.data), args),
      createMany: ({ data, skipDuplicates = false }) => {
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
      update: (args) => project(model, applyData(model, required(first({ where: args.where })), args.data), args),
      updateMany: ({ where, data }) => ({ count: query(model, { where }).map((row) => applyData(model, row, data)).length }),
      upsert: (args) => {
        const existing = first({ where: args.where });
        return project(model, existing ? applyData(model, existing, args.update) : insert(model, args.create), args);
      },
      delete: (args) => {
        const row = required(first({ where: args.where }));
        removeRows(model, [row]);
        return project(model, row, args);
      },
      deleteMany: ({ where } = {}) => {
        const doomed = query(model, { where });
        removeRows(model, doomed);
        return { count: doomed.length };
      },
    };
    return Object.fromEntries(
      Object.entries(methods).map(([name, fn]) => [
        name,
        async (args) => {
          log.push({ scope, model, method: name, write: WRITE_METHODS.has(name), args: cloneValue(args) });
          return fn(args);
        },
      ]),
    );
  };

  const makeClient = (scope) => {
    const models = new Map();
    const client = {
      $queryRaw: async (strings, ...values) => {
        const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
        log.push({ scope, raw: true, sql, values });
        return [{ id: values[0] ?? null }];
      },
      $executeRaw: async (strings, ...values) => {
        const sql = Array.isArray(strings) ? strings.join('?') : String(strings);
        log.push({ scope, raw: true, sql, values });
        return 1;
      },
      $transaction: async (work) => {
        if (typeof work !== 'function') return Promise.all(work);
        txSequence += 1;
        const txScope = `tx${txSequence}`;
        const backup = new Map([...tables].map(([model, rows]) => [model, rows.map((row) => ({ ...row }))]));
        log.push({ scope: txScope, begin: true });
        try {
          const result = await work(makeClient(txScope));
          log.push({ scope: txScope, commit: true });
          return result;
        } catch (error) {
          tables = backup;
          log.push({ scope: txScope, rollback: true });
          throw error;
        }
      },
    };
    return new Proxy(client, {
      get(target, property) {
        if (typeof property !== 'string' || property in target || property === 'then') return target[property];
        if (!models.has(property)) models.set(property, makeModel(property, scope));
        return models.get(property);
      },
    });
  };

  for (const [model, rows] of Object.entries(seed)) rows.forEach((row) => insert(model, row, { checked: false }));

  return {
    prisma: makeClient(ROOT_SCOPE),
    log,
    rows: (model, where = {}) => query(model, { where, orderBy: { createdAt: 'asc' } }).map(cloneValue),
    row: (model, where = {}) => cloneValue(query(model, { where, take: 1 })[0] ?? null),
    insert: (model, data) => insert(model, data, { checked: false }),
    update: (model, where, data) => query(model, { where }).forEach((row) => Object.assign(row, cloneValue(data))),
    remove: (model, where) => removeRows(model, query(model, { where })),
    writes: () => log.filter((entry) => entry.write),
    failInsertsInto: (model) => failingInserts.add(model),
  };
}
