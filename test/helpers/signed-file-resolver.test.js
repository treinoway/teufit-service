import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignedFileHook } from '../../api/hooks/signed-file-hook.js';
import * as signedFiles from '../../src/helpers/signed-file-walker.js';
import { SIGNED_FILE_ANNOTATION } from '../../src/helpers/signed-file-walker.js';
import { PHOTO_READ_URL_EXPIRES_SECONDS, STUDENT_ID, photoKey } from './student-feedback-photo-world.js';

const REQUEST_ID = 'request-1';
const PHOTO_KEY = photoKey(REQUEST_ID, 'front');
const VIDEO_KEY = 'exercise-videos/trainer-1/abc-123.mp4';
const SIGNED_URL = 'https://bucket.example/signed-get';

// Response schema of a list of photos whose storage key is annotated to fill the url sibling
function photoListSchema() {
  return {
    type: 'object',
    properties: {
      photos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            fileKey: { type: 'string', [SIGNED_FILE_ANNOTATION]: 'url' },
            url: { type: ['string', 'null'] },
          },
        },
      },
    },
  };
}

describe('signed file resolver', () => {
  let s3;

  beforeEach(() => {
    s3 = { resolveUrl: vi.fn().mockResolvedValue(SIGNED_URL) };
  });

  describe('resolveSignedFileUrl', () => {
    it('signs a feedback photo key for one hour', async () => {
      const url = await signedFiles.resolveSignedFileUrl(s3, PHOTO_KEY);

      expect(url).toBe(SIGNED_URL);
      expect(s3.resolveUrl).toHaveBeenCalledExactlyOnceWith(PHOTO_KEY, PHOTO_READ_URL_EXPIRES_SECONDS);
    });

    it('keeps signing an exercise video key with the default expiry of the storage', async () => {
      const url = await signedFiles.resolveSignedFileUrl(s3, VIDEO_KEY);

      expect(url).toBe(SIGNED_URL);
      expect(s3.resolveUrl).toHaveBeenCalledExactlyOnceWith(VIDEO_KEY);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['an empty string', ''],
      ['a number', 42],
      ['an avatar key', 'avatars/abc.jpg'],
      ['an unknown prefix', `private/${STUDENT_ID}/front.jpg`],
      ['a feedback photo prefix lookalike', `feedback-photos-old/${STUDENT_ID}/front.jpg`],
      ['an exercise video prefix lookalike', 'exercise-videos-old/trainer-1/abc.mp4'],
      ['a key that only contains a known prefix', `tmp/${PHOTO_KEY}`],
      ['a full URL', `https://cdn.example.com/${PHOTO_KEY}`],
    ])('resolves %s to null without asking the storage', async (_label, key) => {
      const url = await signedFiles.resolveSignedFileUrl(s3, key);

      expect(url).toBeNull();
      expect(s3.resolveUrl).not.toHaveBeenCalled();
    });
  });

  describe('as the resolver of the signed-file hook', () => {
    it('fills the url of every photo of a response from its key', async () => {
      const hook = createSignedFileHook((key) => signedFiles.resolveSignedFileUrl(s3, key));
      const otherKey = photoKey(REQUEST_ID, 'back');
      const payload = { photos: [{ fileKey: PHOTO_KEY }, { fileKey: otherKey }] };

      await hook({ routeOptions: { schema: { response: { 200: photoListSchema() } } } }, { statusCode: 200 }, payload);

      expect(payload.photos).toEqual([
        { fileKey: PHOTO_KEY, url: SIGNED_URL },
        { fileKey: otherKey, url: SIGNED_URL },
      ]);
      expect(s3.resolveUrl).toHaveBeenCalledWith(PHOTO_KEY, PHOTO_READ_URL_EXPIRES_SECONDS);
      expect(s3.resolveUrl).toHaveBeenCalledWith(otherKey, PHOTO_READ_URL_EXPIRES_SECONDS);
    });

    it('leaves an empty photo list untouched', async () => {
      const hook = createSignedFileHook((key) => signedFiles.resolveSignedFileUrl(s3, key));
      const payload = { photos: [] };

      await hook({ routeOptions: { schema: { response: { 200: photoListSchema() } } } }, { statusCode: 200 }, payload);

      expect(payload).toEqual({ photos: [] });
      expect(s3.resolveUrl).not.toHaveBeenCalled();
    });
  });
});
