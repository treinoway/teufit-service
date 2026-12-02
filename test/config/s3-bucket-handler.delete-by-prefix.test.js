import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Send mock shared by every storage client the handler creates
const { send } = vi.hoisted(() => ({ send: vi.fn() }));

vi.mock('@aws-sdk/client-s3', () => {
  class S3Client {
    constructor() {
      this.send = send;
    }
  }
  class ListObjectsV2Command {
    constructor(input) {
      this.input = input;
    }
  }
  class DeleteObjectsCommand {
    constructor(input) {
      this.input = input;
    }
  }
  return {
    S3Client,
    ListObjectsV2Command,
    DeleteObjectsCommand,
    PutObjectCommand: vi.fn(),
    DeleteObjectCommand: vi.fn(),
    GetObjectCommand: vi.fn(),
  };
});

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(),
}));

const BUCKET = 'test-bucket';
const PREFIX = 'feedback-photos/user-1/';
const BATCH_SIZE = 1000;
const NEXT_PAGE_TOKEN = 'token-page-2';
const FIRST_PAGE_KEYS = Object.freeze([`${PREFIX}request-1/front.jpg`, `${PREFIX}request-1/left.jpg`]);
const SECOND_PAGE_KEYS = Object.freeze([`${PREFIX}request-2/front.jpg`]);
const STORAGE_ERROR_MESSAGE = 'S3 unavailable';

// Re-imports the handler singleton after env changes.
async function loadHandler() {
  vi.resetModules();
  return (await import('../../src/config/s3-bucket-handler.js')).default;
}

// Handler with a storage client configured
function loadEnabledHandler() {
  vi.stubEnv('DISABLE_S3_UPLOAD', 'false');
  vi.stubEnv('AWS_DEFAULT_REGION', 'us-east-1');
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'key');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
  vi.stubEnv('AWS_S3_BUCKET_NAME', BUCKET);
  return loadHandler();
}

// Handler with the storage disabled by env
function loadDisabledHandler() {
  vi.stubEnv('DISABLE_S3_UPLOAD', 'true');
  return loadHandler();
}

// ListObjectsV2 response of a page that has another one after it
function truncatedPage(keys, nextToken) {
  return { Contents: keys.map((Key) => ({ Key })), IsTruncated: true, NextContinuationToken: nextToken };
}

// ListObjectsV2 response of the last page
function lastPage(keys) {
  return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false };
}

// Whether a sent command is a listing
function isListCommand(command) {
  return command.constructor.name === 'ListObjectsV2Command';
}

// Inputs of the listing commands sent, in call order
function listInputs() {
  return send.mock.calls.map(([command]) => command).filter(isListCommand).map((command) => command.input);
}

// Inputs of the batch delete commands sent, in call order
function deleteInputs() {
  return send.mock.calls.map(([command]) => command).filter((command) => !isListCommand(command)).map((command) => command.input);
}

// Makes the storage answer the listings with the given pages in order and the deletes with the given responses in order
function answerWith({ pages, deletes = [] }) {
  const pendingPages = [...pages];
  const pendingDeletes = [...deletes];
  send.mockImplementation(async (command) => {
    const next = isListCommand(command) ? pendingPages.shift() : (pendingDeletes.shift() ?? {});
    if (next instanceof Error) throw next;
    return next;
  });
}

describe('s3-bucket-handler deleteByPrefix', () => {
  let consoleError;

  beforeEach(() => {
    send.mockReset();
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('prefix validation', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a number', 42],
      ['an object', { prefix: PREFIX }],
      ['an empty string', ''],
      ['the bare separator', '/'],
      ['a prefix without the trailing slash', PREFIX.slice(0, -1)],
    ])('should throw and send nothing when the prefix is %s', async (_scenario, prefix) => {
      const handler = await loadEnabledHandler();

      await expect(handler.deleteByPrefix(prefix)).rejects.toThrow('deleteByPrefix requires a non-empty prefix ending with "/"');
      expect(send).not.toHaveBeenCalled();
    });

    it('should throw on an invalid prefix even when the storage is disabled', async () => {
      const handler = await loadDisabledHandler();

      await expect(handler.deleteByPrefix('')).rejects.toThrow('deleteByPrefix requires a non-empty prefix ending with "/"');
    });
  });

  describe('storage disabled', () => {
    it('should resolve an empty outcome without calling the storage', async () => {
      const handler = await loadDisabledHandler();

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: 0, failed: false });
      expect(send).not.toHaveBeenCalled();
    });
  });

  describe('single page', () => {
    it('should list the prefix in the bucket with a page sized to one batch delete', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [lastPage(FIRST_PAGE_KEYS)] });

      await handler.deleteByPrefix(PREFIX);

      expect(listInputs()).toEqual([{ Bucket: BUCKET, Prefix: PREFIX, MaxKeys: BATCH_SIZE, ContinuationToken: undefined }]);
    });

    it('should delete every listed key in one quiet batch', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [lastPage(FIRST_PAGE_KEYS)] });

      await handler.deleteByPrefix(PREFIX);

      expect(deleteInputs()).toEqual([
        { Bucket: BUCKET, Delete: { Objects: FIRST_PAGE_KEYS.map((Key) => ({ Key })), Quiet: true } },
      ]);
    });

    it('should resolve the number of deleted objects without failure', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [lastPage(FIRST_PAGE_KEYS)] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: FIRST_PAGE_KEYS.length, failed: false });
      expect(consoleError).not.toHaveBeenCalled();
    });

    it('should not list again when the page is not truncated even if it carries a token', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [{ ...lastPage(FIRST_PAGE_KEYS), NextContinuationToken: NEXT_PAGE_TOKEN }] });

      await handler.deleteByPrefix(PREFIX);

      expect(listInputs()).toHaveLength(1);
    });
  });

  describe('pagination', () => {
    it('should request the next page with the continuation token of the previous one', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [truncatedPage(FIRST_PAGE_KEYS, NEXT_PAGE_TOKEN), lastPage(SECOND_PAGE_KEYS)] });

      await handler.deleteByPrefix(PREFIX);

      expect(listInputs().map((input) => input.ContinuationToken)).toEqual([undefined, NEXT_PAGE_TOKEN]);
    });

    it('should delete the keys of each page in its own batch', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [truncatedPage(FIRST_PAGE_KEYS, NEXT_PAGE_TOKEN), lastPage(SECOND_PAGE_KEYS)] });

      await handler.deleteByPrefix(PREFIX);

      expect(deleteInputs().map((input) => input.Delete.Objects)).toEqual([
        FIRST_PAGE_KEYS.map((Key) => ({ Key })),
        SECOND_PAGE_KEYS.map((Key) => ({ Key })),
      ]);
    });

    it('should sum the deleted objects of every page', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [truncatedPage(FIRST_PAGE_KEYS, NEXT_PAGE_TOKEN), lastPage(SECOND_PAGE_KEYS)] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: FIRST_PAGE_KEYS.length + SECOND_PAGE_KEYS.length, failed: false });
    });
  });

  describe('empty listing', () => {
    it.each([
      ['an empty Contents', { Contents: [], IsTruncated: false }],
      ['no Contents at all', { IsTruncated: false }],
    ])('should send no batch delete when the listing has %s', async (_scenario, page) => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [page] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: 0, failed: false });
      expect(deleteInputs()).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  describe('storage errors', () => {
    it('should resolve failed without throwing when the listing throws', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [new TypeError(STORAGE_ERROR_MESSAGE)] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: 0, failed: true });
      expect(deleteInputs()).toEqual([]);
    });

    it('should keep the count of the pages already deleted when a later listing throws', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [truncatedPage(FIRST_PAGE_KEYS, NEXT_PAGE_TOKEN), new TypeError(STORAGE_ERROR_MESSAGE)] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: FIRST_PAGE_KEYS.length, failed: true });
    });

    it('should resolve failed without throwing when the batch delete throws', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [lastPage(FIRST_PAGE_KEYS)], deletes: [new TypeError(STORAGE_ERROR_MESSAGE)] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: 0, failed: true });
    });

    it('should keep the count of the pages already deleted when a later batch delete throws', async () => {
      const handler = await loadEnabledHandler();
      answerWith({
        pages: [truncatedPage(FIRST_PAGE_KEYS, NEXT_PAGE_TOKEN), lastPage(SECOND_PAGE_KEYS)],
        deletes: [{}, new TypeError(STORAGE_ERROR_MESSAGE)],
      });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: FIRST_PAGE_KEYS.length, failed: true });
    });

    it('should stop paginating after a thrown error', async () => {
      const handler = await loadEnabledHandler();
      answerWith({
        pages: [truncatedPage(FIRST_PAGE_KEYS, NEXT_PAGE_TOKEN), lastPage(SECOND_PAGE_KEYS)],
        deletes: [new TypeError(STORAGE_ERROR_MESSAGE)],
      });

      await handler.deleteByPrefix(PREFIX);

      expect(listInputs()).toHaveLength(1);
    });

    it('should log the thrown error instead of propagating it', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [new TypeError(STORAGE_ERROR_MESSAGE)] });

      await handler.deleteByPrefix(PREFIX);

      expect(consoleError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(STORAGE_ERROR_MESSAGE));
    });
  });

  describe('per-key errors in the batch delete response', () => {
    const REFUSED = Object.freeze([{ Key: FIRST_PAGE_KEYS[0], Code: 'AccessDenied' }]);

    it('should subtract the refused keys from the count and report failure', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [lastPage(FIRST_PAGE_KEYS)], deletes: [{ Errors: REFUSED }] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: FIRST_PAGE_KEYS.length - REFUSED.length, failed: true });
    });

    it('should keep deleting the following pages and stay failed', async () => {
      const handler = await loadEnabledHandler();
      answerWith({
        pages: [truncatedPage(FIRST_PAGE_KEYS, NEXT_PAGE_TOKEN), lastPage(SECOND_PAGE_KEYS)],
        deletes: [{ Errors: REFUSED }, {}],
      });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({
        deletedCount: FIRST_PAGE_KEYS.length - REFUSED.length + SECOND_PAGE_KEYS.length,
        failed: true,
      });
    });

    it('should treat an empty Errors list as a full success', async () => {
      const handler = await loadEnabledHandler();
      answerWith({ pages: [lastPage(FIRST_PAGE_KEYS)], deletes: [{ Errors: [] }] });

      const outcome = await handler.deleteByPrefix(PREFIX);

      expect(outcome).toEqual({ deletedCount: FIRST_PAGE_KEYS.length, failed: false });
    });
  });
});
