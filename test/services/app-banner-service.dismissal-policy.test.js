import { describe, it, expect, vi, beforeEach } from 'vitest';

import { listBannersForUser, updateBanner } from '../../src/services/app-banner-service.js';
import { Roles } from '../../src/constants/roles.js';
import { BANNER_PROFILES, BannerDismissPolicy, BannerType } from '../../src/constants/app-banner.js';
import { BANNER_MODEL, DISMISSAL_MODEL, createBannerWorld } from '../helpers/app-banner-world.js';

const ADMIN_ID = 'admin-1';
const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';
const SIGNED_GET_URL = 'https://signed.example.com/get';
const TRAINER_USER = Object.freeze({ id: USER_ID, roles: [Roles.TRAINER] });

// Seeds an active banner visible to every profile and plan with no window, unless overridden.
function seedBanner(world, overrides = {}) {
  return world.seed(BANNER_MODEL, {
    title: 'Banner',
    description: null,
    type: BannerType.INFO,
    imageKey: null,
    linkUrl: null,
    ctaLabel: null,
    dismissPolicy: BannerDismissPolicy.ALWAYS,
    profiles: [...BANNER_PROFILES],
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

// Admin update payload that keeps the seeded targeting and only sets the dismiss policy.
function policyUpdate(dismissPolicy) {
  return {
    title: 'Banner',
    description: null,
    type: BannerType.INFO,
    imageKey: null,
    linkUrl: null,
    ctaLabel: null,
    dismissPolicy,
    profiles: [...BANNER_PROFILES],
    planTiers: [],
    startDate: null,
    endDate: null,
    isActive: true,
  };
}

// Mock of the S3 handler methods the service may use to sign image reads.
function makeS3() {
  return {
    getSignedUrl: vi.fn().mockResolvedValue(SIGNED_GET_URL),
    resolveUrl: vi.fn().mockImplementation(async (key) => (key ? SIGNED_GET_URL : null)),
  };
}

describe('app-banner-service.listBannersForUser dismissal vs current dismissPolicy', () => {
  let world;
  let s3;

  async function visibleIds(user) {
    const { items } = await listBannersForUser(world.prisma, s3, user);
    return items.map((item) => item.id);
  }

  beforeEach(() => {
    world = createBannerWorld();
    s3 = makeS3();
  });

  it('hides a banner the user dismissed while its policy is always', async () => {
    const banner = seedBanner(world, { dismissPolicy: BannerDismissPolicy.ALWAYS });
    world.seed(DISMISSAL_MODEL, { bannerId: banner.id, userId: USER_ID });

    expect(await visibleIds(TRAINER_USER)).toEqual([]);
  });

  it('shows a dismissed banner again once its policy is never', async () => {
    const banner = seedBanner(world, { dismissPolicy: BannerDismissPolicy.NEVER });
    world.seed(DISMISSAL_MODEL, { bannerId: banner.id, userId: USER_ID });

    expect(await visibleIds(TRAINER_USER)).toEqual([banner.id]);
  });

  it('shows a dismissed banner again once its policy is session', async () => {
    const banner = seedBanner(world, { dismissPolicy: BannerDismissPolicy.SESSION });
    world.seed(DISMISSAL_MODEL, { bannerId: banner.id, userId: USER_ID });

    expect(await visibleIds(TRAINER_USER)).toEqual([banner.id]);
  });

  it('only hides the dismissed always banner among banners of every policy', async () => {
    const always = seedBanner(world, { order: 0, dismissPolicy: BannerDismissPolicy.ALWAYS });
    const never = seedBanner(world, { order: 1, dismissPolicy: BannerDismissPolicy.NEVER });
    const session = seedBanner(world, { order: 2, dismissPolicy: BannerDismissPolicy.SESSION });
    for (const banner of [always, never, session]) {
      world.seed(DISMISSAL_MODEL, { bannerId: banner.id, userId: USER_ID });
    }

    expect(await visibleIds(TRAINER_USER)).toEqual([never.id, session.id]);
  });

  describe("another user's dismissal", () => {
    it.each([
      BannerDismissPolicy.ALWAYS,
      BannerDismissPolicy.NEVER,
      BannerDismissPolicy.SESSION,
    ])('never hides a %s banner from the user', async (dismissPolicy) => {
      const banner = seedBanner(world, { dismissPolicy });
      world.seed(DISMISSAL_MODEL, { bannerId: banner.id, userId: OTHER_USER_ID });

      expect(await visibleIds(TRAINER_USER)).toEqual([banner.id]);
    });
  });

  describe('when an admin changes the policy after the dismissal', () => {
    it('shows the banner after switching always to never and hides it again after switching back, keeping the dismissal', async () => {
      const banner = seedBanner(world, { dismissPolicy: BannerDismissPolicy.ALWAYS });
      world.seed(DISMISSAL_MODEL, { bannerId: banner.id, userId: USER_ID });

      await updateBanner(world.prisma, s3, banner.id, policyUpdate(BannerDismissPolicy.NEVER));
      const afterNever = await visibleIds(TRAINER_USER);
      await updateBanner(world.prisma, s3, banner.id, policyUpdate(BannerDismissPolicy.ALWAYS));
      const afterAlwaysAgain = await visibleIds(TRAINER_USER);

      expect(afterNever).toEqual([banner.id]);
      expect(afterAlwaysAgain).toEqual([]);
      expect(world.rows(DISMISSAL_MODEL)).toEqual([expect.objectContaining({ bannerId: banner.id, userId: USER_ID })]);
    });
  });
});
