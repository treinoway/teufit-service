import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import {
  createAdminWithToken,
  createTrainerWithToken,
  createStudentWithToken,
} from '../helpers/admin-users.js';
import { createNutritionist } from '../helpers/nutrition-e2e.js';
import { prisma } from '../../src/db.js';
import { Roles } from '../../src/constants/roles.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const DISABLED_S3_URL = 'https://example.com/disabled-s3-upload';
const MISSING_ID = '00000000-0000-4000-8000-000000000000';
const IMAGE_KEY = 'banners/e2e-banner.webp';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const LONG_AGO = '2000-01-01';
const SOON_AFTER_LONG_AGO = '2000-01-02';
const FAR_FUTURE = '2099-01-01';
const FAR_FUTURE_END = '2099-12-31';

const ErrorMessageCode = Object.freeze({
  NOT_FOUND: 'banner.notFound',
  NOT_DISMISSIBLE: 'banner.notDismissible',
  INVALID_LINK: 'banner.invalidLink',
  INVALID_IMAGE: 'banner.invalidImage',
  REORDER_MISMATCH: 'banner.reorderMismatch',
  FORBIDDEN: 'auth.forbidden',
});

const BannerType = Object.freeze({ INFO: 'info', WARNING: 'warning', DANGER: 'danger', PROMO: 'promo', FEATURE: 'feature' });
const DismissPolicy = Object.freeze({ NEVER: 'never', SESSION: 'session', ALWAYS: 'always' });
const BannerStatus = Object.freeze({ ACTIVE: 'active', SCHEDULED: 'scheduled', EXPIRED: 'expired', INACTIVE: 'inactive' });

const CONSUMER_ITEM_KEYS = Object.freeze(['id', 'title', 'description', 'type', 'imageUrl', 'linkUrl', 'ctaLabel', 'dismissPolicy']);

// Valid create/update body for every profile and plan, with an in-app link, unless overridden.
function bannerPayload(overrides = {}) {
  return {
    title: 'Novidade no app',
    description: 'Agora você pode montar treinos com IA.',
    type: BannerType.FEATURE,
    linkUrl: '/ai',
    ctaLabel: 'Experimentar',
    dismissPolicy: DismissPolicy.ALWAYS,
    profiles: [Roles.TRAINER, Roles.NUTRITIONIST],
    planTiers: [],
    isActive: true,
    ...overrides,
  };
}

// why: guards run as preHandler, after schema validation, so each route gets a valid body to reach the auth check
const ADMIN_ROUTES = Object.freeze([
  ['GET', '/admin/banners', undefined],
  ['POST', '/admin/banners', bannerPayload()],
  ['PUT', `/admin/banners/${MISSING_ID}`, bannerPayload()],
  ['DELETE', `/admin/banners/${MISSING_ID}`, undefined],
  ['PATCH', '/admin/banners/reorder', { ids: [MISSING_ID] }],
  ['POST', '/admin/banners/upload-url', { contentType: 'image/png', size: 1024 }],
]);

e2eDescribe('e2e: app banners', () => {
  let app;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    await prisma.appBannerDismissal.deleteMany();
    await prisma.appBanner.deleteMany();
  });

  function auth(accessToken) {
    return { authorization: `Bearer ${accessToken}` };
  }

  async function createBanner(accessToken, overrides = {}) {
    const response = await app.inject({
      method: 'POST',
      url: '/admin/banners',
      headers: auth(accessToken),
      payload: bannerPayload(overrides),
    });
    expect(response.statusCode).toBe(201);
    return response.json();
  }

  async function adminList(accessToken) {
    const response = await app.inject({ method: 'GET', url: '/admin/banners', headers: auth(accessToken) });
    expect(response.statusCode).toBe(200);
    return response.json().items;
  }

  async function userBanners(accessToken) {
    const response = await app.inject({ method: 'GET', url: '/banners', headers: auth(accessToken) });
    expect(response.statusCode).toBe(200);
    return response.json().items;
  }

  function dismiss(accessToken, bannerId) {
    return app.inject({ method: 'POST', url: `/banners/${bannerId}/dismiss`, headers: auth(accessToken) });
  }

  function expectErrorContract(body, { error, messageCode }) {
    expect(body).toEqual(
      expect.objectContaining({
        ...(error ? { error } : {}),
        messageCode,
        message: expect.any(String),
      }),
    );
    expect(body).toHaveProperty('details');
  }

  describe('admin access control', () => {
    it.each(ADMIN_ROUTES)('%s %s returns 401 without a token', async (method, url, payload) => {
      const response = await app.inject({ method, url, payload });

      expect(response.statusCode).toBe(401);
    });

    it.each(ADMIN_ROUTES)('%s %s returns 403 auth.forbidden to a trainer', async (method, url, payload) => {
      const { accessToken } = await createTrainerWithToken(app);

      const response = await app.inject({
        method,
        url,
        headers: auth(accessToken),
        payload,
      });

      expect(response.statusCode).toBe(403);
      expectErrorContract(response.json(), { error: 'FORBIDDEN', messageCode: ErrorMessageCode.FORBIDDEN });
    });

    it('returns 403 to a student on GET /admin/banners', async () => {
      const { accessToken } = await createStudentWithToken(app);

      const response = await app.inject({ method: 'GET', url: '/admin/banners', headers: auth(accessToken) });

      expect(response.statusCode).toBe(403);
    });
  });

  describe('POST /admin/banners', () => {
    it('creates a banner and returns it with order, status and date-only fields', async () => {
      const { accessToken } = await createAdminWithToken(app);

      const banner = await createBanner(accessToken, {
        imageKey: IMAGE_KEY,
        planTiers: [PLATFORM_PLAN_TIERS.PRO],
        startDate: LONG_AGO,
        endDate: FAR_FUTURE_END,
      });

      expect(banner).toMatchObject({
        id: expect.any(String),
        title: 'Novidade no app',
        description: 'Agora você pode montar treinos com IA.',
        type: BannerType.FEATURE,
        imageKey: IMAGE_KEY,
        imageUrl: DISABLED_S3_URL,
        linkUrl: '/ai',
        ctaLabel: 'Experimentar',
        dismissPolicy: DismissPolicy.ALWAYS,
        profiles: [Roles.TRAINER, Roles.NUTRITIONIST],
        planTiers: [PLATFORM_PLAN_TIERS.PRO],
        startDate: LONG_AGO,
        endDate: FAR_FUTURE_END,
        isActive: true,
        order: 0,
        status: BannerStatus.ACTIVE,
      });
    });

    it('appends each new banner after the last one', async () => {
      const { accessToken } = await createAdminWithToken(app);

      const first = await createBanner(accessToken);
      const second = await createBanner(accessToken);

      expect(second.order).toBe(first.order + 1);
    });

    it('returns null dates and image when they are omitted', async () => {
      const { accessToken } = await createAdminWithToken(app);

      const banner = await createBanner(accessToken);

      expect(banner).toMatchObject({ startDate: null, endDate: null, imageUrl: null });
    });

    it('accepts an https link', async () => {
      const { accessToken } = await createAdminWithToken(app);

      const banner = await createBanner(accessToken, { linkUrl: 'https://teufit.com.br/promo' });

      expect(banner.linkUrl).toBe('https://teufit.com.br/promo');
    });

    it.each(['http://teufit.com.br', 'javascript:alert(1)', 'www.teufit.com.br', '//evil.example.com'])(
      'returns 400 banner.invalidLink for %s',
      async (linkUrl) => {
        const { accessToken } = await createAdminWithToken(app);

        const response = await app.inject({
          method: 'POST',
          url: '/admin/banners',
          headers: auth(accessToken),
          payload: bannerPayload({ linkUrl }),
        });

        expect(response.statusCode).toBe(400);
        expectErrorContract(response.json(), { messageCode: ErrorMessageCode.INVALID_LINK });
      },
    );

    it.each([
      ['a link without CTA label', { ctaLabel: null }],
      ['an end date before the start date', { startDate: '2099-02-01', endDate: '2099-01-01' }],
      ['an empty profile list', { profiles: [] }],
      ['an unknown profile', { profiles: [Roles.ADMIN] }],
      ['an unknown type', { type: 'banana' }],
      ['an unknown dismiss policy', { dismissPolicy: 'forever' }],
      ['an unknown plan tier', { planTiers: ['GOLD'] }],
      ['a missing title', { title: undefined }],
      ['a malformed date', { startDate: '01/12/2026' }],
    ])('returns 400 for %s', async (_label, overrides) => {
      const { accessToken } = await createAdminWithToken(app);

      const response = await app.inject({
        method: 'POST',
        url: '/admin/banners',
        headers: auth(accessToken),
        payload: bannerPayload(overrides),
      });

      expect(response.statusCode).toBe(400);
      expectErrorContract(response.json(), { messageCode: expect.any(String) });
      expect(await prisma.appBanner.count()).toBe(0);
    });
  });

  describe('GET /admin/banners', () => {
    it('lists non-deleted banners by order with a computed status', async () => {
      const { accessToken } = await createAdminWithToken(app);
      const active = await createBanner(accessToken, { title: 'Ativo' });
      const scheduled = await createBanner(accessToken, { title: 'Agendado', startDate: FAR_FUTURE });
      const expired = await createBanner(accessToken, { title: 'Expirado', startDate: LONG_AGO, endDate: SOON_AFTER_LONG_AGO });
      const inactive = await createBanner(accessToken, { title: 'Inativo', isActive: false });

      const items = await adminList(accessToken);

      expect(items.map(({ id, status }) => ({ id, status }))).toEqual([
        { id: active.id, status: BannerStatus.ACTIVE },
        { id: scheduled.id, status: BannerStatus.SCHEDULED },
        { id: expired.id, status: BannerStatus.EXPIRED },
        { id: inactive.id, status: BannerStatus.INACTIVE },
      ]);
    });

    it('returns date-only fields as YYYY-MM-DD', async () => {
      const { accessToken } = await createAdminWithToken(app);
      await createBanner(accessToken, { startDate: LONG_AGO, endDate: FAR_FUTURE_END });

      const [item] = await adminList(accessToken);

      expect(item).toMatchObject({ startDate: LONG_AGO, endDate: FAR_FUTURE_END });
    });
  });

  describe('PUT /admin/banners/:bannerId', () => {
    it('replaces the fields and keeps the order', async () => {
      const { accessToken } = await createAdminWithToken(app);
      await createBanner(accessToken);
      const banner = await createBanner(accessToken);

      const response = await app.inject({
        method: 'PUT',
        url: `/admin/banners/${banner.id}`,
        headers: auth(accessToken),
        payload: bannerPayload({
          title: 'Atenção',
          type: BannerType.WARNING,
          linkUrl: null,
          ctaLabel: null,
          dismissPolicy: DismissPolicy.SESSION,
          profiles: [Roles.NUTRITIONIST],
          isActive: false,
        }),
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        id: banner.id,
        title: 'Atenção',
        type: BannerType.WARNING,
        linkUrl: null,
        ctaLabel: null,
        dismissPolicy: DismissPolicy.SESSION,
        profiles: [Roles.NUTRITIONIST],
        isActive: false,
        order: banner.order,
        status: BannerStatus.INACTIVE,
      });
    });

    it('returns 400 banner.invalidLink with the same validation as create', async () => {
      const { accessToken } = await createAdminWithToken(app);
      const banner = await createBanner(accessToken);

      const response = await app.inject({
        method: 'PUT',
        url: `/admin/banners/${banner.id}`,
        headers: auth(accessToken),
        payload: bannerPayload({ linkUrl: 'ftp://teufit.com.br' }),
      });

      expect(response.statusCode).toBe(400);
      expectErrorContract(response.json(), { messageCode: ErrorMessageCode.INVALID_LINK });
    });

    it('returns 404 banner.notFound for an unknown id', async () => {
      const { accessToken } = await createAdminWithToken(app);

      const response = await app.inject({
        method: 'PUT',
        url: `/admin/banners/${MISSING_ID}`,
        headers: auth(accessToken),
        payload: bannerPayload(),
      });

      expect(response.statusCode).toBe(404);
      expectErrorContract(response.json(), { messageCode: ErrorMessageCode.NOT_FOUND });
    });
  });

  describe('DELETE /admin/banners/:bannerId', () => {
    it('soft-deletes the banner and hides it from both lists', async () => {
      const { accessToken } = await createAdminWithToken(app);
      const trainer = await createTrainerWithToken(app);
      const banner = await createBanner(accessToken);

      const response = await app.inject({ method: 'DELETE', url: `/admin/banners/${banner.id}`, headers: auth(accessToken) });

      expect(response.statusCode).toBe(204);
      expect(await adminList(accessToken)).toEqual([]);
      expect(await userBanners(trainer.accessToken)).toEqual([]);
      expect(await prisma.appBanner.findUnique({ where: { id: banner.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    });

    it('returns 404 banner.notFound when deleting twice', async () => {
      const { accessToken } = await createAdminWithToken(app);
      const banner = await createBanner(accessToken);
      await app.inject({ method: 'DELETE', url: `/admin/banners/${banner.id}`, headers: auth(accessToken) });

      const response = await app.inject({ method: 'DELETE', url: `/admin/banners/${banner.id}`, headers: auth(accessToken) });

      expect(response.statusCode).toBe(404);
      expectErrorContract(response.json(), { messageCode: ErrorMessageCode.NOT_FOUND });
    });
  });

  describe('PATCH /admin/banners/reorder', () => {
    it('sets the order to the position of each id', async () => {
      const { accessToken } = await createAdminWithToken(app);
      const first = await createBanner(accessToken, { title: 'A' });
      const second = await createBanner(accessToken, { title: 'B' });
      const third = await createBanner(accessToken, { title: 'C' });

      const response = await app.inject({
        method: 'PATCH',
        url: '/admin/banners/reorder',
        headers: auth(accessToken),
        payload: { ids: [third.id, first.id, second.id] },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().items.map((item) => item.id)).toEqual([third.id, first.id, second.id]);
      expect((await adminList(accessToken)).map((item) => item.id)).toEqual([third.id, first.id, second.id]);
    });

    it('returns 400 banner.reorderMismatch when ids are not the set of banners', async () => {
      const { accessToken } = await createAdminWithToken(app);
      const first = await createBanner(accessToken);
      await createBanner(accessToken);

      const response = await app.inject({
        method: 'PATCH',
        url: '/admin/banners/reorder',
        headers: auth(accessToken),
        payload: { ids: [first.id] },
      });

      expect(response.statusCode).toBe(400);
      expectErrorContract(response.json(), { messageCode: ErrorMessageCode.REORDER_MISMATCH });
    });

    it('returns 400 banner.reorderMismatch when a deleted banner is included', async () => {
      const { accessToken } = await createAdminWithToken(app);
      const kept = await createBanner(accessToken);
      const removed = await createBanner(accessToken);
      await app.inject({ method: 'DELETE', url: `/admin/banners/${removed.id}`, headers: auth(accessToken) });

      const response = await app.inject({
        method: 'PATCH',
        url: '/admin/banners/reorder',
        headers: auth(accessToken),
        payload: { ids: [removed.id, kept.id] },
      });

      expect(response.statusCode).toBe(400);
      expectErrorContract(response.json(), { messageCode: ErrorMessageCode.REORDER_MISMATCH });
    });
  });

  describe('POST /admin/banners/upload-url', () => {
    it.each(['image/jpeg', 'image/png', 'image/webp'])('returns a presigned PUT url for %s', async (contentType) => {
      const { accessToken } = await createAdminWithToken(app);

      const response = await app.inject({
        method: 'POST',
        url: '/admin/banners/upload-url',
        headers: auth(accessToken),
        payload: { contentType, size: MAX_IMAGE_BYTES },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        uploadUrl: DISABLED_S3_URL,
        key: expect.stringMatching(/^banners\/.+\.(jpg|jpeg|png|webp)$/),
      });
    });

    it.each([
      ['an unsupported type', { contentType: 'image/gif', size: 1024 }],
      ['a file over 2 MB', { contentType: 'image/png', size: MAX_IMAGE_BYTES + 1 }],
    ])('returns 400 banner.invalidImage for %s', async (_label, payload) => {
      const { accessToken } = await createAdminWithToken(app);

      const response = await app.inject({
        method: 'POST',
        url: '/admin/banners/upload-url',
        headers: auth(accessToken),
        payload,
      });

      expect(response.statusCode).toBe(400);
      expectErrorContract(response.json(), { messageCode: ErrorMessageCode.INVALID_IMAGE });
    });
  });

  describe('GET /banners', () => {
    it('returns 401 without a token', async () => {
      const response = await app.inject({ method: 'GET', url: '/banners' });

      expect(response.statusCode).toBe(401);
    });

    it('returns { items } with only the consumer fields, ordered by order', async () => {
      const admin = await createAdminWithToken(app);
      const trainer = await createTrainerWithToken(app);
      const first = await createBanner(admin.accessToken, { title: 'Primeiro', imageKey: IMAGE_KEY });
      const second = await createBanner(admin.accessToken, {
        title: 'Segundo',
        type: BannerType.INFO,
        description: undefined,
        linkUrl: undefined,
        ctaLabel: undefined,
        dismissPolicy: DismissPolicy.NEVER,
      });

      const items = await userBanners(trainer.accessToken);

      expect(items).toEqual([
        {
          id: first.id,
          title: 'Primeiro',
          description: 'Agora você pode montar treinos com IA.',
          type: BannerType.FEATURE,
          imageUrl: DISABLED_S3_URL,
          linkUrl: '/ai',
          ctaLabel: 'Experimentar',
          dismissPolicy: DismissPolicy.ALWAYS,
        },
        {
          id: second.id,
          title: 'Segundo',
          description: null,
          type: BannerType.INFO,
          imageUrl: null,
          linkUrl: null,
          ctaLabel: null,
          dismissPolicy: DismissPolicy.NEVER,
        },
      ]);
      expect(Object.keys(items[0]).sort()).toEqual([...CONSUMER_ITEM_KEYS].sort());
    });

    it('hides inactive, scheduled and expired banners and keeps banners inside the window', async () => {
      const admin = await createAdminWithToken(app);
      const trainer = await createTrainerWithToken(app);
      const inWindow = await createBanner(admin.accessToken, { startDate: LONG_AGO, endDate: FAR_FUTURE_END });
      await createBanner(admin.accessToken, { isActive: false });
      await createBanner(admin.accessToken, { startDate: FAR_FUTURE });
      await createBanner(admin.accessToken, { startDate: LONG_AGO, endDate: SOON_AFTER_LONG_AGO });

      const items = await userBanners(trainer.accessToken);

      expect(items.map((item) => item.id)).toEqual([inWindow.id]);
    });

    it('targets by profile', async () => {
      const admin = await createAdminWithToken(app);
      const trainer = await createTrainerWithToken(app);
      const nutritionist = await createNutritionist(app);
      const forTrainers = await createBanner(admin.accessToken, { profiles: [Roles.TRAINER] });
      const forNutritionists = await createBanner(admin.accessToken, { profiles: [Roles.NUTRITIONIST] });

      expect((await userBanners(trainer.accessToken)).map((item) => item.id)).toEqual([forTrainers.id]);
      expect((await userBanners(nutritionist.accessToken)).map((item) => item.id)).toEqual([forNutritionists.id]);
    });

    it('returns no banner to a student', async () => {
      const admin = await createAdminWithToken(app);
      const student = await createStudentWithToken(app);
      await createBanner(admin.accessToken);

      expect(await userBanners(student.accessToken)).toEqual([]);
    });

    it('targets by the trainer effective plan tier', async () => {
      const admin = await createAdminWithToken(app);
      const freeTrainer = await createTrainerWithToken(app);
      const proTrainer = await createTrainerWithToken(app);
      await provisionTrainerPlan(proTrainer.trainerId, PLATFORM_PLAN_TIERS.PRO);
      const allPlans = await createBanner(admin.accessToken, { planTiers: [] });
      const proOnly = await createBanner(admin.accessToken, { planTiers: [PLATFORM_PLAN_TIERS.PRO] });

      expect((await userBanners(proTrainer.accessToken)).map((item) => item.id)).toEqual([allPlans.id, proOnly.id]);
      expect((await userBanners(freeTrainer.accessToken)).map((item) => item.id)).toEqual([allPlans.id]);
    });

    it('never shows a tier-targeted banner to a nutritionist-only user', async () => {
      const admin = await createAdminWithToken(app);
      const nutritionist = await createNutritionist(app);
      const allPlans = await createBanner(admin.accessToken, { profiles: [Roles.NUTRITIONIST], planTiers: [] });
      await createBanner(admin.accessToken, {
        profiles: [Roles.NUTRITIONIST],
        planTiers: Object.values(PLATFORM_PLAN_TIERS),
      });

      expect((await userBanners(nutritionist.accessToken)).map((item) => item.id)).toEqual([allPlans.id]);
    });
  });

  describe('POST /banners/:bannerId/dismiss', () => {
    it('returns 204, is idempotent and hides the banner from that user only', async () => {
      const admin = await createAdminWithToken(app);
      const trainer = await createTrainerWithToken(app);
      const otherTrainer = await createTrainerWithToken(app);
      const banner = await createBanner(admin.accessToken, { dismissPolicy: DismissPolicy.ALWAYS });

      const first = await dismiss(trainer.accessToken, banner.id);
      const second = await dismiss(trainer.accessToken, banner.id);

      expect(first.statusCode).toBe(204);
      expect(second.statusCode).toBe(204);
      expect(await prisma.appBannerDismissal.count({ where: { bannerId: banner.id } })).toBe(1);
      expect(await userBanners(trainer.accessToken)).toEqual([]);
      expect((await userBanners(otherTrainer.accessToken)).map((item) => item.id)).toEqual([banner.id]);
    });

    it.each([DismissPolicy.NEVER, DismissPolicy.SESSION])(
      'returns 422 banner.notDismissible for policy %s',
      async (dismissPolicy) => {
        const admin = await createAdminWithToken(app);
        const trainer = await createTrainerWithToken(app);
        const banner = await createBanner(admin.accessToken, { dismissPolicy });

        const response = await dismiss(trainer.accessToken, banner.id);

        expect(response.statusCode).toBe(422);
        expectErrorContract(response.json(), { messageCode: ErrorMessageCode.NOT_DISMISSIBLE });
      },
    );

    it('returns 404 banner.notFound for an unknown banner', async () => {
      const trainer = await createTrainerWithToken(app);

      const response = await dismiss(trainer.accessToken, MISSING_ID);

      expect(response.statusCode).toBe(404);
      expectErrorContract(response.json(), { messageCode: ErrorMessageCode.NOT_FOUND });
    });

    it('returns 401 without a token', async () => {
      const response = await app.inject({ method: 'POST', url: `/banners/${MISSING_ID}/dismiss` });

      expect(response.statusCode).toBe(401);
    });
  });
});
