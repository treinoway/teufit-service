const LOGGABLE_TYPES = Object.freeze(['string', 'number']);

// Keeps a string or number as it is; null for anything else.
function loggableOrNull(value) {
  return LOGGABLE_TYPES.includes(typeof value) ? value : null;
}

// What of an error's cause may go to the logs: its identifying fields, never the message or stack (they can quote a key).
export function describeErrorCause(error) {
  const cause = error?.cause;
  if (!cause || typeof cause !== 'object') return undefined;
  return {
    type: loggableOrNull(cause.type),
    code: loggableOrNull(cause.code),
    param: loggableOrNull(cause.param),
    statusCode: loggableOrNull(cause.statusCode),
    requestId: loggableOrNull(cause.requestId),
  };
}
