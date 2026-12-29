import { describe, it, expect } from 'vitest';

import { describeErrorCause } from '../../src/errors/describe-error-cause.js';

const DESCRIBED_CAUSE = Object.freeze({
  type: 'StripeInvalidRequestError',
  code: 'parameter_unknown',
  param: 'payment_method_types',
  statusCode: 400,
  requestId: 'req_unit_1',
});
const EMPTY_CAUSE = Object.freeze({ type: null, code: null, param: null, statusCode: null, requestId: null });

// Builds an error that carries the given cause.
function errorCausedBy(cause) {
  return new Error('outer', { cause });
}

describe('describeErrorCause', () => {
  it.each([
    ['there is no error', null],
    ['the error has no cause', new Error('outer')],
    ['the cause is null', errorCausedBy(null)],
    ['the cause is a string', errorCausedBy('sk_test_in_a_string')],
  ])('should return undefined when %s', (_scenario, error) => {
    expect(describeErrorCause(error)).toBeUndefined();
  });

  it('should return only the five known fields, never the message, the stack or anything else', () => {
    const cause = Object.assign(new Error('Invalid API Key provided: sk_test_secret'), DESCRIBED_CAUSE, { raw: { key: 'sk_test_secret' } });

    const described = describeErrorCause(errorCausedBy(cause));

    expect(described).toStrictEqual(DESCRIBED_CAUSE);
    expect(Reflect.ownKeys(described).sort()).toEqual(Object.keys(DESCRIBED_CAUSE).sort());
  });

  it('should return null for each field the cause does not have', () => {
    expect(describeErrorCause(errorCausedBy({}))).toStrictEqual(EMPTY_CAUSE);
  });

  it('should return null for a field that is not a string or a number', () => {
    const cause = { type: { secret: 'x' }, code: ['x'], param: true, statusCode: () => 400, requestId: undefined };

    expect(describeErrorCause(errorCausedBy(cause))).toStrictEqual(EMPTY_CAUSE);
  });
});
