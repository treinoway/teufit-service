import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  createBanner,
  listBannersForAdmin,
  updateBanner,
  deleteBanner,
  reorderBanners,
  createBannerUploadUrl,
  listBannersForUser,
  dismissBanner,
} from '../../src/services/app-banner-service.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import { Roles } from '../../src/constants/roles.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { formatDateOnly } from '../../src/helpers/date-helpers.js';
import {
  BANNER_MODEL,
  DISMISSAL_MODEL,
  TRAINER_MODEL,
  createBannerWorld,
} from '../helpers/app-banner-world.js';

vi.mock('../../src/services/platform-plan-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTrainerPlan: vi.fn(),
}));

const ADMIN_ID = 'admin-1';
const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';
const TRAINER_ID = 'trainer-1';
const UNKNOWN_ID = 'banner-unknown';
const SIGNED_GET_URL = 'https://signed.example.com/get';
const SIGNED_PUT_URL = 'https://signed.example.com/put';
const IMAGE_KEY = 'banners/promo.webp';
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

// why: 02:00 UTC on Dec 10 is still Dec 9 in America/Sao_Paulo (UTC-3), so a UTC-based "today" fails these tests
const NOW = new Date('2026-12-10T02:00:00.000Z');
const TODAY = '2026-12-09';
const YESTERDAY = '2026-12-08';
const TOMORROW = '2026-12-10';

const MessageCode = Object.freeze({
  NOT_FOUND: 'banner.notFound',
  NOT_DISMISSIBLE: 'banner.notDismissible',
  INVALID_LINK: 'banner.invalidLink',
  INVALID_IMAGE: 'banner.invalidImage',
  REORDER_MISMATCH: 'banner.reorderMismatch',
});

const BannerType = Object.freeze({
  INFO: 'info',
  WARNING: 'warning',
  DANGER: 'danger',
  PROMO: 'promo',
  FEATURE: 'feature',
});

const DismissPolicy = Object.freeze({ NEVER: 'never', SESSION: 'session', ALWAYS: 'always' });

const BannerStatus = Object.freeze({
  ACTIVE: 'active',
  SCHEDULED: 'scheduled',
  EXPIRED: 'expired',
  INACTIVE: 'inactive',
});

const BOTH_PROFILES = Object.freeze([Roles.TRAINER, Roles.NUTRITIONIST]);

// Valid create/update payload; every targeting field explicit unless overridden.
function bannerInput(overrides = {}) {
  return {
    title: 'Novidade no app',
    description: 'Agora você pode montar treinos com IA.',
    type: BannerType.FEATURE,
    imageKey: null,
    linkUrl: '/ai',
    ctaLabel: 'Experimentar',
    dismissPolicy: DismissPolicy.ALWAYS,
    profiles: [...BOTH_PROFILES],
    planTiers: [],
    startDate: null,
    endDate: null,
    isActive: true,
    ...overrides,
  };
}

// Seeds a banner row: active, visible to both profiles and every plan, no window, unless overridden.
function seedBanner(world, overrides = {}) {
  return world.seed(BANNER_MODEL, {
    title: 'Banner',
    description: null,
    type: BannerType.INFO,
    imageKey: null,
    linkUrl: null,
    ctaLabel: null,
    dismissPolicy: DismissPolicy.NEVER,
    profiles: [...BOTH_PROFILES],
    planTiers: [],
    startDate: null,
    endDate: null,
    isActive: true,
    deletedAt: null,
    order: 0,
    createdById: ADMIN_ID,
    ...overrides,
  });
}

// Mock of the S3 handler methods the service may use to sign uploads and reads.
function makeS3() {
  return {
    getSignedPutUrl: vi.fn().mockResolvedValue(SIGNED_PUT_URL),
    getSignedUrl: vi.fn().mockResolvedValue(SIGNED_GET_URL),
    resolveUrl: vi.fn().mockImplementation(async (key) => (key ? SIGNED_GET_URL : null)),
  };
}

// Stored banner row by id.
function storedBanner(world, id) {
  return world.rows(BANNER_MODEL).find((row) => row.id === id);
}

let world;
let s3;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  world = createBannerWorld();
  world.setClock(NOW);
  s3 = makeS3();
  getTrainerPlan.mockResolvedValue({ tier: PLATFORM_PLAN_TIERS.FREE });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('app-banner-service.createBanner', () => {
  it('stores every field and the creating admin', async () => {
    const created = await createBanner(world.prisma, s3, bannerInput({
      planTiers: [PLATFORM_PLAN_TIERS.PRO],
      profiles: [Roles.TRAINER],
      startDate: TODAY,
      endDate: TOMORROW,
    }), ADMIN_ID);

    const row = storedBanner(world, created.id);
    expect(row).toMatchObject({
      title: 'Novidade no app',
      description: 'Agora você pode montar treinos com IA.',
      type: BannerType.FEATURE,
      linkUrl: '/ai',
      ctaLabel: 'Experimentar',
      dismissPolicy: DismissPolicy.ALWAYS,
      profiles: [Roles.TRAINER],
      planTiers: [PLATFORM_PLAN_TIERS.PRO],
      isActive: true,
      deletedAt: null,
      createdById: ADMIN_ID,
    });
    expect(formatDateOnly(row.startDate)).toBe(TODAY);
    expect(formatDateOnly(row.endDate)).toBe(TOMORROW);
  });

  it('returns the banner with date-only fields as YYYY-MM-DD and a computed status', async () => {
    const created = await createBanner(world.prisma, s3, bannerInput({ startDate: TODAY, endDate: TOMORROW }), ADMIN_ID);

    expect(created).toMatchObject({
      id: expect.any(String),
      title: 'Novidade no app',
      startDate: TODAY,
      endDate: TOMORROW,
      status: BannerStatus.ACTIVE,
    });
  });

  it('places the new banner after the last one (order = last + 1)', async () => {
    seedBanner(world, { order: 0 });
    seedBanner(world, { order: 1 });
    seedBanner(world, { order: 4 });

    const created = await createBanner(world.prisma, s3, bannerInput(), ADMIN_ID);

    expect(storedBanner(world, created.id).order).toBe(5);
  });

  it('starts at order 0 when there is no banner yet', async () => {
    const created = await createBanner(world.prisma, s3, bannerInput(), ADMIN_ID);

    expect(storedBanner(world, created.id).order).toBe(0);
  });

  it.each(['/students', '/', 'https://teufit.com.br/promo'])('accepts the link %s', async (linkUrl) => {
    const created = await createBanner(world.prisma, s3, bannerInput({ linkUrl }), ADMIN_ID);

    expect(storedBanner(world, created.id).linkUrl).toBe(linkUrl);
  });

  it.each([
    'http://teufit.com.br',
    'javascript:alert(1)',
    'www.teufit.com.br',
    'ftp://teufit.com.br/file',
    'students',
    '//evil.example.com/phish',
  ])('rejects the link %s with banner.invalidLink', async (linkUrl) => {
    await expect(createBanner(world.prisma, s3, bannerInput({ linkUrl }), ADMIN_ID)).rejects.toMatchObject({
      httpStatus: 400,
      messageCode: MessageCode.INVALID_LINK,
    });
    expect(world.rows(BANNER_MODEL)).toHaveLength(0);
  });

  it('accepts a banner without link and without CTA label', async () => {
    const created = await createBanner(world.prisma, s3, bannerInput({ linkUrl: null, ctaLabel: null }), ADMIN_ID);

    expect(storedBanner(world, created.id)).toMatchObject({ linkUrl: null, ctaLabel: null });
  });

  it.each([null, undefined, '', '   '])('rejects a link without CTA label (%s)', async (ctaLabel) => {
    await expect(createBanner(world.prisma, s3, bannerInput({ ctaLabel }), ADMIN_ID)).rejects.toMatchObject({
      httpStatus: 400,
    });
    expect(world.rows(BANNER_MODEL)).toHaveLength(0);
  });

  it('rejects an end date before the start date', async () => {
    const input = bannerInput({ startDate: TOMORROW, endDate: TODAY });

    await expect(createBanner(world.prisma, s3, input, ADMIN_ID)).rejects.toMatchObject({ httpStatus: 400 });
    expect(world.rows(BANNER_MODEL)).toHaveLength(0);
  });

  it('accepts an end date equal to the start date', async () => {
    const created = await createBanner(world.prisma, s3, bannerInput({ startDate: TODAY, endDate: TODAY }), ADMIN_ID);

    expect(formatDateOnly(storedBanner(world, created.id).endDate)).toBe(TODAY);
  });

  it('rejects an empty profile list', async () => {
    await expect(createBanner(world.prisma, s3, bannerInput({ profiles: [] }), ADMIN_ID)).rejects.toMatchObject({
      httpStatus: 400,
    });
    expect(world.rows(BANNER_MODEL)).toHaveLength(0);
  });
});

describe('app-banner-service.listBannersForAdmin', () => {
  it('returns non-deleted banners ordered by order asc', async () => {
    const second = seedBanner(world, { title: 'Segundo', order: 2 });
    const first = seedBanner(world, { title: 'Primeiro', order: 1 });
    seedBanner(world, { title: 'Excluído', order: 0, deletedAt: new Date('2026-12-01T00:00:00Z') });

    const items = await listBannersForAdmin(world.prisma, s3);

    expect(items.map((item) => item.id)).toEqual([first.id, second.id]);
  });

  it.each([
    ['inactive when isActive is false, even inside the window', { isActive: false, startDate: YESTERDAY, endDate: TOMORROW }, BannerStatus.INACTIVE],
    ['scheduled when the start date is after today', { startDate: TOMORROW }, BannerStatus.SCHEDULED],
    ['expired when the end date is before today', { endDate: YESTERDAY }, BannerStatus.EXPIRED],
    ['active when today (Sao Paulo) is the end date, although UTC is already the next day', { endDate: TODAY }, BannerStatus.ACTIVE],
    ['active when today (Sao Paulo) is the start date', { startDate: TODAY }, BannerStatus.ACTIVE],
    ['active when there is no window', {}, BannerStatus.ACTIVE],
  ])('computes status %s', async (_label, overrides, expectedStatus) => {
    seedBanner(world, overrides);

    const [item] = await listBannersForAdmin(world.prisma, s3);

    expect(item.status).toBe(expectedStatus);
  });

  it('formats startDate and endDate as YYYY-MM-DD', async () => {
    seedBanner(world, { startDate: YESTERDAY, endDate: TOMORROW });

    const [item] = await listBannersForAdmin(world.prisma, s3);

    expect(item).toMatchObject({ startDate: YESTERDAY, endDate: TOMORROW });
  });

  it('returns null dates when the banner has no window', async () => {
    seedBanner(world);

    const [item] = await listBannersForAdmin(world.prisma, s3);

    expect(item).toMatchObject({ startDate: null, endDate: null });
  });

  it('signs imageUrl when the banner has an image and returns null otherwise', async () => {
    seedBanner(world, { order: 0, imageKey: IMAGE_KEY });
    seedBanner(world, { order: 1, imageKey: null });

    const [withImage, withoutImage] = await listBannersForAdmin(world.prisma, s3);

    expect(withImage).toMatchObject({ imageKey: IMAGE_KEY, imageUrl: SIGNED_GET_URL });
    expect(withoutImage.imageUrl).toBeNull();
  });

  it('exposes the targeting and policy fields the manager edits', async () => {
    seedBanner(world, {
      type: BannerType.PROMO,
      dismissPolicy: DismissPolicy.SESSION,
      profiles: [Roles.NUTRITIONIST],
      planTiers: [PLATFORM_PLAN_TIERS.DIAMOND],
      linkUrl: 'https://teufit.com.br',
      ctaLabel: 'Ver',
      order: 3,
    });

    const [item] = await listBannersForAdmin(world.prisma, s3);

    expect(item).toMatchObject({
      type: BannerType.PROMO,
      dismissPolicy: DismissPolicy.SESSION,
      profiles: [Roles.NUTRITIONIST],
      planTiers: [PLATFORM_PLAN_TIERS.DIAMOND],
      linkUrl: 'https://teufit.com.br',
      ctaLabel: 'Ver',
      isActive: true,
      order: 3,
    });
  });
});

describe('app-banner-service.updateBanner', () => {
  it('replaces the fields and keeps the order', async () => {
    const banner = seedBanner(world, { order: 7, linkUrl: '/old', ctaLabel: 'Antigo', imageKey: IMAGE_KEY });

    await updateBanner(world.prisma, s3, banner.id, bannerInput({
      title: 'Novo título',
      type: BannerType.WARNING,
      linkUrl: null,
      ctaLabel: null,
      imageKey: null,
      dismissPolicy: DismissPolicy.SESSION,
      profiles: [Roles.NUTRITIONIST],
      endDate: TOMORROW,
      isActive: false,
    }));

    const row = storedBanner(world, banner.id);
    expect(row).toMatchObject({
      title: 'Novo título',
      type: BannerType.WARNING,
      linkUrl: null,
      ctaLabel: null,
      imageKey: null,
      dismissPolicy: DismissPolicy.SESSION,
      profiles: [Roles.NUTRITIONIST],
      isActive: false,
      order: 7,
    });
    expect(formatDateOnly(row.endDate)).toBe(TOMORROW);
  });

  it('returns the updated banner with its computed status', async () => {
    const banner = seedBanner(world);

    const updated = await updateBanner(world.prisma, s3, banner.id, bannerInput({ isActive: false }));

    expect(updated).toMatchObject({ id: banner.id, status: BannerStatus.INACTIVE });
  });

  it('throws banner.notFound for an unknown id', async () => {
    await expect(updateBanner(world.prisma, s3, UNKNOWN_ID, bannerInput())).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: MessageCode.NOT_FOUND,
    });
  });

  it('throws banner.notFound for a deleted banner', async () => {
    const banner = seedBanner(world, { deletedAt: new Date('2026-12-01T00:00:00Z') });

    await expect(updateBanner(world.prisma, s3, banner.id, bannerInput())).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: MessageCode.NOT_FOUND,
    });
  });

  it('applies the link validation and leaves the row unchanged', async () => {
    const banner = seedBanner(world, { title: 'Original' });

    await expect(
      updateBanner(world.prisma, s3, banner.id, bannerInput({ title: 'Alterado', linkUrl: 'http://insecure.example.com' })),
    ).rejects.toMatchObject({ httpStatus: 400, messageCode: MessageCode.INVALID_LINK });
    expect(storedBanner(world, banner.id).title).toBe('Original');
  });

  it('applies the date window validation', async () => {
    const banner = seedBanner(world);

    await expect(
      updateBanner(world.prisma, s3, banner.id, bannerInput({ startDate: TOMORROW, endDate: YESTERDAY })),
    ).rejects.toMatchObject({ httpStatus: 400 });
  });

  it('applies the CTA label validation', async () => {
    const banner = seedBanner(world);

    await expect(
      updateBanner(world.prisma, s3, banner.id, bannerInput({ linkUrl: '/ai', ctaLabel: null })),
    ).rejects.toMatchObject({ httpStatus: 400 });
  });
});

describe('app-banner-service.deleteBanner', () => {
  it('soft-deletes the banner', async () => {
    const banner = seedBanner(world);

    await deleteBanner(world.prisma, banner.id);

    expect(storedBanner(world, banner.id).deletedAt).toBeInstanceOf(Date);
  });

  it('removes the banner from the admin list', async () => {
    const banner = seedBanner(world);

    await deleteBanner(world.prisma, banner.id);

    expect(await listBannersForAdmin(world.prisma, s3)).toEqual([]);
  });

  it('throws banner.notFound for an unknown id', async () => {
    await expect(deleteBanner(world.prisma, UNKNOWN_ID)).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: MessageCode.NOT_FOUND,
    });
  });

  it('throws banner.notFound for an already deleted banner', async () => {
    const banner = seedBanner(world, { deletedAt: new Date('2026-12-01T00:00:00Z') });

    await expect(deleteBanner(world.prisma, banner.id)).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: MessageCode.NOT_FOUND,
    });
  });
});

describe('app-banner-service.reorderBanners', () => {
  let first;
  let second;
  let third;
  let deleted;

  beforeEach(() => {
    first = seedBanner(world, { title: 'A', order: 0 });
    second = seedBanner(world, { title: 'B', order: 1 });
    third = seedBanner(world, { title: 'C', order: 2 });
    deleted = seedBanner(world, { title: 'X', order: 3, deletedAt: new Date('2026-12-01T00:00:00Z') });
  });

  it('sets each banner order to its position in ids', async () => {
    await reorderBanners(world.prisma, s3, [third.id, first.id, second.id]);

    expect(storedBanner(world, third.id).order).toBe(0);
    expect(storedBanner(world, first.id).order).toBe(1);
    expect(storedBanner(world, second.id).order).toBe(2);
  });

  it('returns the admin list in the new order', async () => {
    const items = await reorderBanners(world.prisma, s3, [third.id, first.id, second.id]);

    expect(items.map((item) => item.id)).toEqual([third.id, first.id, second.id]);
  });

  it.each([
    ['a banner is missing', () => [first.id, second.id]],
    ['an unknown id is included', () => [first.id, second.id, third.id, UNKNOWN_ID]],
    ['an id is repeated', () => [first.id, second.id, third.id, third.id]],
    ['a deleted banner is included', () => [first.id, second.id, third.id, deleted.id]],
    ['the list is empty', () => []],
  ])('throws banner.reorderMismatch when %s', async (_label, buildIds) => {
    await expect(reorderBanners(world.prisma, s3, buildIds())).rejects.toMatchObject({
      httpStatus: 400,
      messageCode: MessageCode.REORDER_MISMATCH,
    });
    expect([first, second, third].map((banner) => storedBanner(world, banner.id).order)).toEqual([0, 1, 2]);
  });
});

describe('app-banner-service.createBannerUploadUrl', () => {
  it.each([
    ['image/jpeg', /^banners\/.+\.(jpg|jpeg)$/],
    ['image/png', /^banners\/.+\.png$/],
    ['image/webp', /^banners\/.+\.webp$/],
  ])('returns a presigned PUT url and a banners/ key for %s', async (contentType, keyPattern) => {
    const result = await createBannerUploadUrl(s3, { contentType, size: 500 * 1024 });

    expect(result).toMatchObject({ uploadUrl: SIGNED_PUT_URL, key: expect.stringMatching(keyPattern) });
    expect(s3.getSignedPutUrl).toHaveBeenCalledWith(expect.objectContaining({ key: result.key, contentType }));
  });

  it('generates a different key on each call', async () => {
    const first = await createBannerUploadUrl(s3, { contentType: 'image/png', size: 1024 });
    const second = await createBannerUploadUrl(s3, { contentType: 'image/png', size: 1024 });

    expect(first.key).not.toBe(second.key);
  });

  it('accepts a file of exactly 2 MB', async () => {
    const result = await createBannerUploadUrl(s3, { contentType: 'image/png', size: MAX_IMAGE_BYTES });

    expect(result.uploadUrl).toBe(SIGNED_PUT_URL);
  });

  it('rejects a file larger than 2 MB with banner.invalidImage', async () => {
    await expect(
      createBannerUploadUrl(s3, { contentType: 'image/png', size: MAX_IMAGE_BYTES + 1 }),
    ).rejects.toMatchObject({ httpStatus: 400, messageCode: MessageCode.INVALID_IMAGE });
    expect(s3.getSignedPutUrl).not.toHaveBeenCalled();
  });

  it.each(['image/gif', 'image/svg+xml', 'video/mp4', 'application/pdf'])(
    'rejects %s with banner.invalidImage',
    async (contentType) => {
      await expect(createBannerUploadUrl(s3, { contentType, size: 1024 })).rejects.toMatchObject({
        httpStatus: 400,
        messageCode: MessageCode.INVALID_IMAGE,
      });
      expect(s3.getSignedPutUrl).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 1.5])('rejects the non-positive or fractional size %s', async (size) => {
    await expect(createBannerUploadUrl(s3, { contentType: 'image/png', size })).rejects.toMatchObject({
      httpStatus: 400,
    });
    expect(s3.getSignedPutUrl).not.toHaveBeenCalled();
  });
});

describe('app-banner-service.listBannersForUser', () => {
  const trainer = { id: USER_ID, roles: [Roles.TRAINER] };
  const nutritionist = { id: USER_ID, roles: [Roles.NUTRITIONIST] };
  const trainerAndNutritionist = { id: USER_ID, roles: [Roles.TRAINER, Roles.NUTRITIONIST] };

  async function visibleIds(user) {
    const { items } = await listBannersForUser(world.prisma, s3, user);
    return items.map((item) => item.id);
  }

  beforeEach(() => {
    world.seed(TRAINER_MODEL, { id: TRAINER_ID, userId: USER_ID });
  });

  it('returns { items } with only the consumer fields', async () => {
    const banner = seedBanner(world, {
      title: 'Promo',
      description: 'Desconto',
      type: BannerType.PROMO,
      imageKey: IMAGE_KEY,
      linkUrl: 'https://teufit.com.br/promo',
      ctaLabel: 'Ver oferta',
      dismissPolicy: DismissPolicy.ALWAYS,
    });

    const result = await listBannersForUser(world.prisma, s3, trainer);

    expect(result).toEqual({
      items: [{
        id: banner.id,
        title: 'Promo',
        description: 'Desconto',
        type: BannerType.PROMO,
        imageUrl: SIGNED_GET_URL,
        linkUrl: 'https://teufit.com.br/promo',
        ctaLabel: 'Ver oferta',
        dismissPolicy: DismissPolicy.ALWAYS,
      }],
    });
  });

  it('returns a null imageUrl for a banner without image', async () => {
    seedBanner(world);

    const { items: [item] } = await listBannersForUser(world.prisma, s3, trainer);

    expect(item.imageUrl).toBeNull();
  });

  it('orders the banners by order asc', async () => {
    const last = seedBanner(world, { order: 9 });
    const first = seedBanner(world, { order: 1 });

    expect(await visibleIds(trainer)).toEqual([first.id, last.id]);
  });

  it('excludes inactive and deleted banners', async () => {
    const visible = seedBanner(world);
    seedBanner(world, { isActive: false });
    seedBanner(world, { deletedAt: new Date('2026-12-01T00:00:00Z') });

    expect(await visibleIds(trainer)).toEqual([visible.id]);
  });

  it('includes banners whose window starts or ends today (inclusive, Sao Paulo)', async () => {
    const startsToday = seedBanner(world, { order: 0, startDate: TODAY });
    const endsToday = seedBanner(world, { order: 1, endDate: TODAY });
    const onlyToday = seedBanner(world, { order: 2, startDate: TODAY, endDate: TODAY });

    expect(await visibleIds(trainer)).toEqual([startsToday.id, endsToday.id, onlyToday.id]);
  });

  it('excludes scheduled and expired banners', async () => {
    seedBanner(world, { startDate: TOMORROW });
    seedBanner(world, { endDate: YESTERDAY });

    expect(await visibleIds(trainer)).toEqual([]);
  });

  it('shows a banner only to users whose roles intersect its profiles', async () => {
    const forTrainers = seedBanner(world, { order: 0, profiles: [Roles.TRAINER] });
    const forNutritionists = seedBanner(world, { order: 1, profiles: [Roles.NUTRITIONIST] });

    expect(await visibleIds(trainer)).toEqual([forTrainers.id]);
    expect(await visibleIds(nutritionist)).toEqual([forNutritionists.id]);
    expect(await visibleIds(trainerAndNutritionist)).toEqual([forTrainers.id, forNutritionists.id]);
  });

  it.each([
    ['an admin-only user', [Roles.ADMIN]],
    ['a user without professional role', []],
  ])('returns no banner to %s', async (_label, roles) => {
    seedBanner(world);

    expect(await visibleIds({ id: OTHER_USER_ID, roles })).toEqual([]);
  });

  describe('plan tier targeting', () => {
    it('shows an all-plans banner (empty planTiers) to every matching profile', async () => {
      const banner = seedBanner(world, { planTiers: [] });

      expect(await visibleIds(trainer)).toEqual([banner.id]);
      expect(await visibleIds(nutritionist)).toEqual([banner.id]);
    });

    it('shows a tier-targeted banner to a trainer whose effective tier is listed', async () => {
      getTrainerPlan.mockResolvedValue({ tier: PLATFORM_PLAN_TIERS.PRO });
      const banner = seedBanner(world, { planTiers: [PLATFORM_PLAN_TIERS.PRO, PLATFORM_PLAN_TIERS.PLATINUM] });

      expect(await visibleIds(trainer)).toEqual([banner.id]);
    });

    it('resolves the tier from the trainer profile id, not the user id', async () => {
      seedBanner(world, { planTiers: [PLATFORM_PLAN_TIERS.PRO] });

      await listBannersForUser(world.prisma, s3, trainer);

      expect(getTrainerPlan).toHaveBeenCalledWith(expect.anything(), TRAINER_ID);
    });

    it('hides a tier-targeted banner from a trainer on another tier', async () => {
      getTrainerPlan.mockResolvedValue({ tier: PLATFORM_PLAN_TIERS.FREE });
      seedBanner(world, { planTiers: [PLATFORM_PLAN_TIERS.DIAMOND] });

      expect(await visibleIds(trainer)).toEqual([]);
    });

    it('matches a trainer who is also a nutritionist by the trainer tier, even on a nutritionist-only banner', async () => {
      getTrainerPlan.mockResolvedValue({ tier: PLATFORM_PLAN_TIERS.PRO });
      const banner = seedBanner(world, { profiles: [Roles.NUTRITIONIST], planTiers: [PLATFORM_PLAN_TIERS.PRO] });

      expect(await visibleIds(trainerAndNutritionist)).toEqual([banner.id]);
    });

    it('never shows a tier-targeted banner to a nutritionist-only user', async () => {
      getTrainerPlan.mockResolvedValue({ tier: PLATFORM_PLAN_TIERS.FREE });
      const tierList = [...Object.values(PLATFORM_PLAN_TIERS)];
      seedBanner(world, { profiles: [Roles.NUTRITIONIST], planTiers: tierList });

      expect(await visibleIds({ id: OTHER_USER_ID, roles: [Roles.NUTRITIONIST] })).toEqual([]);
      expect(getTrainerPlan).not.toHaveBeenCalled();
    });

    it('treats a trainer role without trainer profile as having no tier', async () => {
      const allPlans = seedBanner(world, { order: 0, planTiers: [] });
      seedBanner(world, { order: 1, planTiers: [PLATFORM_PLAN_TIERS.FREE] });

      expect(await visibleIds({ id: OTHER_USER_ID, roles: [Roles.TRAINER] })).toEqual([allPlans.id]);
      expect(getTrainerPlan).not.toHaveBeenCalled();
    });
  });

  describe('dismissals', () => {
    it('excludes a banner the user dismissed', async () => {
      const dismissed = seedBanner(world, { order: 0, dismissPolicy: DismissPolicy.ALWAYS });
      const kept = seedBanner(world, { order: 1, dismissPolicy: DismissPolicy.ALWAYS });
      world.seed(DISMISSAL_MODEL, { bannerId: dismissed.id, userId: USER_ID });

      expect(await visibleIds(trainer)).toEqual([kept.id]);
    });

    it('keeps showing the banner to users who did not dismiss it', async () => {
      const banner = seedBanner(world, { dismissPolicy: DismissPolicy.ALWAYS });
      world.seed(DISMISSAL_MODEL, { bannerId: banner.id, userId: OTHER_USER_ID });

      expect(await visibleIds(trainer)).toEqual([banner.id]);
    });
  });
});

describe('app-banner-service.dismissBanner', () => {
  it('records the dismissal of an always banner for the user', async () => {
    const banner = seedBanner(world, { dismissPolicy: DismissPolicy.ALWAYS });

    await dismissBanner(world.prisma, banner.id, USER_ID);

    expect(world.rows(DISMISSAL_MODEL)).toEqual([expect.objectContaining({ bannerId: banner.id, userId: USER_ID })]);
  });

  it('is idempotent: dismissing twice keeps one dismissal and does not throw', async () => {
    const banner = seedBanner(world, { dismissPolicy: DismissPolicy.ALWAYS });

    await dismissBanner(world.prisma, banner.id, USER_ID);
    await dismissBanner(world.prisma, banner.id, USER_ID);

    expect(world.rows(DISMISSAL_MODEL)).toHaveLength(1);
  });

  it('hides the banner from that user afterwards', async () => {
    world.seed(TRAINER_MODEL, { id: TRAINER_ID, userId: USER_ID });
    const banner = seedBanner(world, { dismissPolicy: DismissPolicy.ALWAYS });

    await dismissBanner(world.prisma, banner.id, USER_ID);

    const { items } = await listBannersForUser(world.prisma, s3, { id: USER_ID, roles: [Roles.TRAINER] });
    expect(items).toEqual([]);
  });

  it.each([DismissPolicy.NEVER, DismissPolicy.SESSION])(
    'throws 422 banner.notDismissible for policy %s',
    async (dismissPolicy) => {
      const banner = seedBanner(world, { dismissPolicy });

      await expect(dismissBanner(world.prisma, banner.id, USER_ID)).rejects.toMatchObject({
        httpStatus: 422,
        messageCode: MessageCode.NOT_DISMISSIBLE,
      });
      expect(world.rows(DISMISSAL_MODEL)).toHaveLength(0);
    },
  );

  it('throws banner.notFound for an unknown id', async () => {
    await expect(dismissBanner(world.prisma, UNKNOWN_ID, USER_ID)).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: MessageCode.NOT_FOUND,
    });
  });

  it('throws banner.notFound for a deleted banner', async () => {
    const banner = seedBanner(world, { dismissPolicy: DismissPolicy.ALWAYS, deletedAt: new Date('2026-12-01T00:00:00Z') });

    await expect(dismissBanner(world.prisma, banner.id, USER_ID)).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: MessageCode.NOT_FOUND,
    });
  });
});
