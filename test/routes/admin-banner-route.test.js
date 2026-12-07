import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: { client: 'app-prisma' } }));
vi.mock('../../src/config/s3-bucket-handler.js', () => ({ default: { client: 's3-bucket-handler' } }));
vi.mock('../../src/services/app-banner-service.js', () => ({
  createBanner: vi.fn(),
  listBannersForAdmin: vi.fn(),
  updateBanner: vi.fn(),
  deleteBanner: vi.fn(),
  reorderBanners: vi.fn(),
  createBannerUploadUrl: vi.fn(),
  listBannersForUser: vi.fn(),
  dismissBanner: vi.fn(),
}));

import { prisma } from '../../src/db.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { setupApp } from '../helpers/setup-app.js';
import { AppError } from '../../src/errors/app-error.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import {
  BannerType,
  BannerDismissPolicy,
  BannerStatus,
  BannerErrorCode,
  BannerMessageCode,
  BANNER_TITLE_MAX,
} from '../../src/constants/app-banner.js';
import {
  createBanner,
  listBannersForAdmin,
  updateBanner,
  deleteBanner,
  reorderBanners,
  createBannerUploadUrl,
} from '../../src/services/app-banner-service.js';

const ADMIN_ID = '0a4c2b1e-7d3f-4e9a-8b5c-6d7e8f9a0b1c';
const ADMIN_EMAIL = 'admin@example.com';
const BANNER_ID = '5f2e1d3c-4b6a-4789-9abc-def012345678';
const OTHER_BANNER_ID = '6a3f2e4d-5c7b-4890-8bcd-ef0123456789';
const INVALID_BANNER_ID = 'not-a-uuid';
const BANNERS_URL = '/admin/banners';
const BANNER_URL = `${BANNERS_URL}/${BANNER_ID}`;
const REORDER_URL = `${BANNERS_URL}/reorder`;
const UPLOAD_URL = `${BANNERS_URL}/upload-url`;
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_FAILED = 'validation.failed';
const FORBIDDEN_MESSAGE_CODE = 'auth.forbidden';
const IMAGE_KEY = 'banners/abc.png';
const SIGNED_IMAGE_URL = 'https://bucket.example.com/banners/abc.png?signature=1';
const PRESIGNED_UPLOAD = { uploadUrl: 'https://bucket.example.com/put?signature=1', key: IMAGE_KEY };
const UPLOAD_BODY = { contentType: 'image/png', size: 1024 };
const CREATED_AT = '2026-11-30T10:00:00.000Z';

const VALID_BODY = Object.freeze({
  title: 'Nova funcionalidade',
  description: 'Confira o novo painel',
  type: BannerType.FEATURE,
  imageKey: IMAGE_KEY,
  linkUrl: '/dashboard',
  ctaLabel: 'Ver agora',
  dismissPolicy: BannerDismissPolicy.ALWAYS,
  profiles: [Roles.TRAINER],
  planTiers: [PLATFORM_PLAN_TIERS.PRO],
  startDate: '2026-12-01',
  endDate: '2026-12-31',
  isActive: true,
});

const ADMIN_BANNER = Object.freeze({
  id: BANNER_ID,
  ...VALID_BODY,
  imageUrl: SIGNED_IMAGE_URL,
  order: 0,
  status: BannerStatus.SCHEDULED,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
});

const OTHER_ADMIN_BANNER = Object.freeze({ ...ADMIN_BANNER, id: OTHER_BANNER_ID, order: 1 });

const INVALID_BODIES = [
  ['an unknown type', { type: 'unknown' }],
  ['an unknown dismissPolicy', { dismissPolicy: 'forever' }],
  ['an unknown plan tier', { planTiers: ['GOLD'] }],
  ['an unknown profile', { profiles: [Roles.STUDENT] }],
  ['an empty profiles list', { profiles: [] }],
  ['duplicated profiles', { profiles: [Roles.TRAINER, Roles.TRAINER] }],
  ['a malformed startDate', { startDate: '01/12/2026' }],
  ['a malformed endDate', { endDate: '2026-13-45' }],
  ['an empty title', { title: '' }],
  ['a title over the limit', { title: 'a'.repeat(BANNER_TITLE_MAX + 1) }],
  ['a non-boolean isActive', { isActive: 'yes' }],
];

const REQUIRED_FIELDS = ['title', 'type', 'dismissPolicy', 'profiles'];

// Builds a valid banner body without the given field.
function bodyWithout(field) {
  const { [field]: _omitted, ...rest } = VALID_BODY;
  return rest;
}

// Builds the AppError the banner service throws for a refusal.
function bannerError(httpStatus, error, messageCode) {
  return new AppError({ httpStatus, error, messageCode, message: 'Service fallback message.' });
}

describe('admin banner routes', () => {
  let app;

  const tokenFor = (roles) => app.jwt.sign({ sub: ADMIN_ID, email: ADMIN_EMAIL, roles, status: UserStatus.ACTIVE });
  const auth = (roles = [Roles.ADMIN]) => ({ authorization: `Bearer ${tokenFor(roles)}` });

  const ROUTES = [
    ['GET', BANNERS_URL, undefined, listBannersForAdmin],
    ['POST', BANNERS_URL, VALID_BODY, createBanner],
    ['PUT', BANNER_URL, VALID_BODY, updateBanner],
    ['DELETE', BANNER_URL, undefined, deleteBanner],
    ['PATCH', REORDER_URL, { ids: [BANNER_ID] }, reorderBanners],
    ['POST', UPLOAD_URL, UPLOAD_BODY, createBannerUploadUrl],
  ];

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    listBannersForAdmin.mockResolvedValue([ADMIN_BANNER]);
    createBanner.mockResolvedValue(ADMIN_BANNER);
    updateBanner.mockResolvedValue(ADMIN_BANNER);
    deleteBanner.mockResolvedValue(undefined);
    reorderBanners.mockResolvedValue([OTHER_ADMIN_BANNER, ADMIN_BANNER]);
    createBannerUploadUrl.mockResolvedValue(PRESIGNED_UPLOAD);
  });

  describe('access control', () => {
    it.each(ROUTES)('%s %s should answer 401 without a token and not reach the service', async (method, url, payload, serviceFn) => {
      const res = await app.inject({ method, url, payload });

      expect(res.statusCode).toBe(401);
      expect(serviceFn).not.toHaveBeenCalled();
    });

    it.each(ROUTES)('%s %s should answer 403 auth.forbidden for a trainer without the admin role', async (method, url, payload, serviceFn) => {
      const res = await app.inject({ method, url, payload, headers: auth([Roles.TRAINER, Roles.NUTRITIONIST]) });

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: 'FORBIDDEN', messageCode: FORBIDDEN_MESSAGE_CODE, message: expect.any(String) });
      expect(serviceFn).not.toHaveBeenCalled();
    });
  });

  describe(`GET ${BANNERS_URL}`, () => {
    it('should ask the service with the app prisma client and the s3 handler', async () => {
      await app.inject({ method: 'GET', url: BANNERS_URL, headers: auth() });

      expect(listBannersForAdmin).toHaveBeenCalledTimes(1);
      expect(listBannersForAdmin).toHaveBeenCalledWith(prisma, s3BucketHandler);
    });

    it('should answer 200 with the banners wrapped in items', async () => {
      const res = await app.inject({ method: 'GET', url: BANNERS_URL, headers: auth() });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [ADMIN_BANNER] });
    });
  });

  describe(`POST ${BANNERS_URL}`, () => {
    const post = (payload = VALID_BODY) => app.inject({ method: 'POST', url: BANNERS_URL, headers: auth(), payload });

    it('should answer 201 with the created banner', async () => {
      const res = await post();

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual(ADMIN_BANNER);
    });

    it('should hand the prisma client, the s3 handler, the body and the admin id to the service', async () => {
      await post();

      expect(createBanner).toHaveBeenCalledTimes(1);
      expect(createBanner).toHaveBeenCalledWith(prisma, s3BucketHandler, VALID_BODY, ADMIN_ID);
    });

    it('should accept a minimal body with only the required fields', async () => {
      const minimal = { title: VALID_BODY.title, type: BannerType.INFO, dismissPolicy: BannerDismissPolicy.NEVER, profiles: [Roles.NUTRITIONIST] };

      const res = await post(minimal);

      expect(res.statusCode).toBe(201);
      expect(createBanner).toHaveBeenCalledWith(prisma, s3BucketHandler, minimal, ADMIN_ID);
    });

    it('should accept null for the nullable fields', async () => {
      const nullable = { ...VALID_BODY, description: null, imageKey: null, linkUrl: null, ctaLabel: null, startDate: null, endDate: null };

      const res = await post(nullable);

      expect(res.statusCode).toBe(201);
    });

    it.each(INVALID_BODIES)('should answer 400 validation.failed for %s without reaching the service', async (_label, override) => {
      const res = await post({ ...VALID_BODY, ...override });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_FAILED });
      expect(createBanner).not.toHaveBeenCalled();
    });

    it.each(REQUIRED_FIELDS)('should answer 400 validation.failed when %s is missing', async (field) => {
      const res = await post(bodyWithout(field));

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_FAILED });
      expect(createBanner).not.toHaveBeenCalled();
    });

    it('should drop unknown body fields before reaching the service', async () => {
      const res = await post({ ...VALID_BODY, order: 99, status: BannerStatus.ACTIVE });

      expect(res.statusCode).toBe(201);
      expect(createBanner).toHaveBeenCalledWith(prisma, s3BucketHandler, VALID_BODY, ADMIN_ID);
    });

    it('should answer 400 banner.invalidLink in the unified error contract', async () => {
      createBanner.mockRejectedValue(bannerError(400, BannerErrorCode.INVALID_LINK, BannerMessageCode.INVALID_LINK));

      const res = await post();

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: BannerErrorCode.INVALID_LINK,
        messageCode: BannerMessageCode.INVALID_LINK,
        message: expect.any(String),
      });
    });
  });

  describe(`PUT ${BANNERS_URL}/:bannerId`, () => {
    const put = (url = BANNER_URL, payload = VALID_BODY) => app.inject({ method: 'PUT', url, headers: auth(), payload });

    it('should answer 200 with the updated banner', async () => {
      const res = await put();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(ADMIN_BANNER);
    });

    it('should hand the prisma client, the s3 handler, the banner id and the body to the service', async () => {
      await put();

      expect(updateBanner).toHaveBeenCalledTimes(1);
      expect(updateBanner).toHaveBeenCalledWith(prisma, s3BucketHandler, BANNER_ID, VALID_BODY);
    });

    it('should answer 400 validation.failed for a banner id that is not a uuid', async () => {
      const res = await put(`${BANNERS_URL}/${INVALID_BANNER_ID}`);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_FAILED });
      expect(updateBanner).not.toHaveBeenCalled();
    });

    it.each(INVALID_BODIES)('should answer 400 validation.failed for %s', async (_label, override) => {
      const res = await put(BANNER_URL, { ...VALID_BODY, ...override });

      expect(res.statusCode).toBe(400);
      expect(updateBanner).not.toHaveBeenCalled();
    });

    it('should answer 404 banner.notFound in the unified error contract', async () => {
      updateBanner.mockRejectedValue(bannerError(404, BannerErrorCode.NOT_FOUND, BannerMessageCode.NOT_FOUND));

      const res = await put();

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({
        error: BannerErrorCode.NOT_FOUND,
        messageCode: BannerMessageCode.NOT_FOUND,
        message: expect.any(String),
      });
    });
  });

  describe(`DELETE ${BANNERS_URL}/:bannerId`, () => {
    const remove = (url = BANNER_URL) => app.inject({ method: 'DELETE', url, headers: auth() });

    it('should answer 204 with an empty body', async () => {
      const res = await remove();

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
    });

    it('should hand the prisma client and the banner id to the service', async () => {
      await remove();

      expect(deleteBanner).toHaveBeenCalledTimes(1);
      expect(deleteBanner).toHaveBeenCalledWith(prisma, BANNER_ID);
    });

    it('should answer 400 validation.failed for a banner id that is not a uuid', async () => {
      const res = await remove(`${BANNERS_URL}/${INVALID_BANNER_ID}`);

      expect(res.statusCode).toBe(400);
      expect(deleteBanner).not.toHaveBeenCalled();
    });

    it('should answer 404 banner.notFound in the unified error contract', async () => {
      deleteBanner.mockRejectedValue(bannerError(404, BannerErrorCode.NOT_FOUND, BannerMessageCode.NOT_FOUND));

      const res = await remove();

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: BannerErrorCode.NOT_FOUND, messageCode: BannerMessageCode.NOT_FOUND });
    });
  });

  describe(`PATCH ${REORDER_URL}`, () => {
    const IDS = [OTHER_BANNER_ID, BANNER_ID];
    const reorder = (payload = { ids: IDS }) => app.inject({ method: 'PATCH', url: REORDER_URL, headers: auth(), payload });

    it('should answer 200 with the banners in the new order wrapped in items', async () => {
      const res = await reorder();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [OTHER_ADMIN_BANNER, ADMIN_BANNER] });
    });

    it('should hand the prisma client, the s3 handler and the ids to the service', async () => {
      await reorder();

      expect(reorderBanners).toHaveBeenCalledTimes(1);
      expect(reorderBanners).toHaveBeenCalledWith(prisma, s3BucketHandler, IDS);
    });

    it('should not be captured by the :bannerId routes', async () => {
      await reorder();

      expect(updateBanner).not.toHaveBeenCalled();
    });

    it('should answer 400 validation.failed when ids is missing', async () => {
      const res = await reorder({});

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_FAILED });
      expect(reorderBanners).not.toHaveBeenCalled();
    });

    it('should answer 400 validation.failed when ids is an object instead of a list', async () => {
      const res = await reorder({ ids: { first: BANNER_ID } });

      expect(res.statusCode).toBe(400);
      expect(reorderBanners).not.toHaveBeenCalled();
    });

    it('should answer 400 banner.reorderMismatch in the unified error contract', async () => {
      reorderBanners.mockRejectedValue(bannerError(400, BannerErrorCode.REORDER_MISMATCH, BannerMessageCode.REORDER_MISMATCH));

      const res = await reorder();

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: BannerErrorCode.REORDER_MISMATCH,
        messageCode: BannerMessageCode.REORDER_MISMATCH,
        message: expect.any(String),
      });
    });
  });

  describe(`POST ${UPLOAD_URL}`, () => {
    const upload = (payload = UPLOAD_BODY) => app.inject({ method: 'POST', url: UPLOAD_URL, headers: auth(), payload });

    it('should answer 200 with the presigned upload url and key', async () => {
      const res = await upload();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(PRESIGNED_UPLOAD);
    });

    it('should hand the s3 handler and the body to the service', async () => {
      await upload();

      expect(createBannerUploadUrl).toHaveBeenCalledTimes(1);
      expect(createBannerUploadUrl).toHaveBeenCalledWith(s3BucketHandler, UPLOAD_BODY);
    });

    it('should not be captured by the create route', async () => {
      await upload();

      expect(createBanner).not.toHaveBeenCalled();
    });

    it.each([
      ['contentType is missing', { size: 1024 }],
      ['size is missing', { contentType: 'image/png' }],
      ['size is not an integer', { contentType: 'image/png', size: 'big' }],
    ])('should answer 400 validation.failed when %s', async (_label, payload) => {
      const res = await upload(payload);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_FAILED });
      expect(createBannerUploadUrl).not.toHaveBeenCalled();
    });

    it('should answer 400 banner.invalidImage in the unified error contract', async () => {
      createBannerUploadUrl.mockRejectedValue(bannerError(400, BannerErrorCode.INVALID_IMAGE, BannerMessageCode.INVALID_IMAGE));

      const res = await upload({ contentType: 'image/gif', size: 1024 });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: BannerErrorCode.INVALID_IMAGE,
        messageCode: BannerMessageCode.INVALID_IMAGE,
        message: expect.any(String),
      });
    });
  });
});
