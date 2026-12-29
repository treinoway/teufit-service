// True for a nested relation row (plain object), false for scalars such as Date, Decimal or string arrays
function isRelationValue(value) {
  if (Array.isArray(value)) return value.some((item) => isRelationValue(item));
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

// Scalar columns of a row, without its nested relations
function scalarsOf(row) {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => !isRelationValue(value)));
}

// Value of one selected or included key: the stored value for `true`, a recursive projection for a nested select/include
function projectKey(row, key, spec) {
  if (spec === true) return row[key] === undefined ? null : row[key];
  return projectRow(row[key], spec);
}

// Applies a select or include map to a row, keeping only the requested keys
function applySpec(row, spec, base) {
  const projected = { ...base };
  for (const [key, value] of Object.entries(spec)) {
    if (!value) continue;
    projected[key] = projectKey(row, key, value);
  }
  return projected;
}

/**
 * Answers a row the way Prisma would for the given `select`/`include`: unselected columns and relations are dropped.
 *
 * @param {object|object[]|null|undefined} row - Full stored row (relations nested as plain objects)
 * @param {{ select?: object, include?: object }} [args]
 * @returns {object|object[]|null}
 */
export function projectRow(row, args = {}) {
  if (row === null || row === undefined) return null;
  if (Array.isArray(row)) return row.map((item) => projectRow(item, args));
  if (args.select) return applySpec(row, args.select, {});
  if (args.include) return applySpec(row, args.include, scalarsOf(row));
  return scalarsOf(row);
}

/**
 * Scalar part of a Prisma `data` object (nested writes such as `socials: { upsert }` are left out).
 *
 * @param {object} data
 * @returns {object}
 */
export function scalarData(data = {}) {
  return scalarsOf(data);
}
