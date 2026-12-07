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
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import {
  BannerType,
  BannerDismissPolicy,
  BannerErrorCode,
  BannerMessageCode,
} from '../../src/constants/app-banner.js';
import { listBannersForUser, dismissBanner } from '../../src/services/app-banner-service.js';

const USER_ID = '1b2c3d4e-5f60-4718-89ab-cdef01234567';
const USER_EMAIL = 'trainer@example.com';
const BANNER_ID = '5f2e1d3c-4b6a-4789-9abc-def012345678';
const INVALID_BANNER_ID = 'not-a-uuid';
const LIST_URL = '/banners';
const DISMISS_URL = `${LIST_URL}/${BANNER_ID}/dismiss`;
const LANGUAGE_HEADER = 'app-language';
const ENGLISH = 'en-US';

const USER_BANNER = Object.freeze({
  id: BANNER_ID,
  title: 'Novidade',
  description: null,
  type: BannerType.PROMO,
  imageUrl: null,
  linkUrl: 'https://teufit.com.br',
  ctaLabel: 'Saiba mais',
  dismissPolicy: BannerDismissPolicy.ALWAYS,
});

const CALLER_ROLES = [
  ['the trainer role', [Roles.TRAINER]],
  ['the nutritionist role', [Roles.NUTRITIONIST]],
  ['no role', []],
];

// Builds the AppError the banner service throws for a refusal.
function bannerError(httpStatus, error, messageCode) {
  return new AppError({ httpStatus, error, messageCode, message: 'Service fallback message.' });
}

describe('banner routes for logged users', () => {
  let app;

  const tokenFor = (roles) => app.jwt.sign({ sub: USER_ID, email: USER_EMAIL, roles, status: UserStatus.ACTIVE });
  const auth = (roles = [Roles.TRAINER]) => ({ authorization: `Bearer ${tokenFor(roles)}` });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    listBannersForUser.mockResolvedValue({ items: [USER_BANNER] });
    dismissBanner.mockResolvedValue(undefined);
  });

  describe(`GET ${LIST_URL}`, () => {
    const list = (headers = auth()) => app.inject({ method: 'GET', url: LIST_URL, headers });

    it('should answer 401 without a token and not reach the service', async () => {
      const res = await list({});

      expect(res.statusCode).toBe(401);
      expect(listBannersForUser).not.toHaveBeenCalled();
    });

    it.each(CALLER_ROLES)('should answer 200 for a user with %s', async (_label, roles) => {
      const res = await list(auth(roles));

      expect(res.statusCode).toBe(200);
    });

    it('should hand the prisma client, the s3 handler and the user id and roles to the service', async () => {
      await list(auth([Roles.TRAINER, Roles.NUTRITIONIST]));

      expect(listBannersForUser).toHaveBeenCalledTimes(1);
      expect(listBannersForUser).toHaveBeenCalledWith(
        prisma,
        s3BucketHandler,
        expect.objectContaining({ id: USER_ID, roles: [Roles.TRAINER, Roles.NUTRITIONIST] }),
      );
    });

    it('should answer the items the service returns in the user banner shape', async () => {
      const res = await list();

      expect(res.json()).toEqual({ items: [USER_BANNER] });
    });

    it('should not leak admin-only fields the service might return', async () => {
      listBannersForUser.mockResolvedValue({ items: [{ ...USER_BANNER, order: 3, profiles: [Roles.TRAINER], imageKey: 'banners/x.png' }] });

      const res = await list();

      expect(Object.keys(res.json().items[0]).sort()).toEqual(Object.keys(USER_BANNER).sort());
    });

    it('should answer an empty list when there is nothing to show', async () => {
      listBannersForUser.mockResolvedValue({ items: [] });

      const res = await list();

      expect(res.json()).toEqual({ items: [] });
    });
  });

  describe(`POST ${LIST_URL}/:bannerId/dismiss`, () => {
    const dismiss = (options = {}) => app.inject({ method: 'POST', url: DISMISS_URL, headers: auth(), ...options });

    it('should answer 401 without a token and not reach the service', async () => {
      const res = await dismiss({ headers: {} });

      expect(res.statusCode).toBe(401);
      expect(dismissBanner).not.toHaveBeenCalled();
    });

    it('should answer 204 with an empty body', async () => {
      const res = await dismiss();

      expect(res.statusCode).toBe(204);
      expect(res.body).toBe('');
    });

    it('should hand the prisma client, the banner id and the user id to the service', async () => {
      await dismiss();

      expect(dismissBanner).toHaveBeenCalledTimes(1);
      expect(dismissBanner).toHaveBeenCalledWith(prisma, BANNER_ID, USER_ID);
    });

    it('should accept an empty JSON body', async () => {
      const res = await dismiss({ payload: {} });

      expect(res.statusCode).toBe(204);
    });

    it('should answer 400 validation.failed for a banner id that is not a uuid', async () => {
      const res = await dismiss({ url: `${LIST_URL}/${INVALID_BANNER_ID}/dismiss` });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
      expect(dismissBanner).not.toHaveBeenCalled();
    });

    it('should answer 404 banner.notFound in the unified error contract', async () => {
      dismissBanner.mockRejectedValue(bannerError(404, BannerErrorCode.NOT_FOUND, BannerMessageCode.NOT_FOUND));

      const res = await dismiss();

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({
        error: BannerErrorCode.NOT_FOUND,
        messageCode: BannerMessageCode.NOT_FOUND,
        message: expect.any(String),
      });
    });

    it('should answer 422 banner.notDismissible translated to pt-BR by default', async () => {
      dismissBanner.mockRejectedValue(bannerError(422, BannerErrorCode.NOT_DISMISSIBLE, BannerMessageCode.NOT_DISMISSIBLE));

      const res = await dismiss();

      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({
        error: BannerErrorCode.NOT_DISMISSIBLE,
        messageCode: BannerMessageCode.NOT_DISMISSIBLE,
        message: ptBR.errors[BannerMessageCode.NOT_DISMISSIBLE],
      });
    });

    it('should translate banner.notDismissible to en-US when asked', async () => {
      dismissBanner.mockRejectedValue(bannerError(422, BannerErrorCode.NOT_DISMISSIBLE, BannerMessageCode.NOT_DISMISSIBLE));

      const res = await dismiss({ headers: { ...auth(), [LANGUAGE_HEADER]: ENGLISH } });

      expect(res.json().message).toBe(enUS.errors[BannerMessageCode.NOT_DISMISSIBLE]);
    });
  });
});
