import { randomUUID } from 'node:crypto';
import { AppError, NotFoundAppError, ValidationAppError } from '../errors/app-error.js';
import { withDeadlockRetry } from '../helpers/db-retry.js';
import { formatDateOnly, parseDateOnlyAsUtc, todayInBusinessTz } from '../helpers/date-helpers.js';
import { getTrainerPlan } from './platform-plan-service.js';
import { Roles } from '../constants/roles.js';
import { PLATFORM_PLAN_TIER_ORDER } from '../constants/platform-plan.js';
import {
  BannerType,
  BannerDismissPolicy,
  BannerStatus,
  BannerErrorCode,
  BannerMessageCode,
  BANNER_PROFILES,
  BANNER_TITLE_MAX,
  BANNER_DESCRIPTION_MAX,
  BANNER_CTA_LABEL_MAX,
  BANNER_LINK_MAX,
  BANNER_INTERNAL_LINK_PREFIX,
  BANNER_EXTERNAL_LINK_PREFIX,
  BANNER_PROTOCOL_RELATIVE_PREFIX,
  BANNER_KEY_PREFIX,
  BANNER_MAX_IMAGE_BYTES,
  BANNER_UPLOAD_URL_EXPIRES_SECONDS,
  BANNER_IMAGE_URL_EXPIRES_SECONDS,
  BANNER_MIME_TO_EXTENSION,
} from '../constants/app-banner.js';

const BANNER_TYPES = Object.values(BannerType);
const DISMISS_POLICIES = Object.values(BannerDismissPolicy);
const NON_PERSISTENT_DISMISS_POLICIES = Object.freeze([BannerDismissPolicy.NEVER, BannerDismissPolicy.SESSION]);
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const UNSAFE_LINK_CHARACTERS = /[\s\\]/;
const NOT_DELETED = Object.freeze({ deletedAt: null });

// Builds a 400 validation error for a single field.
function invalidField(field, message) {
  return new ValidationAppError({ message, details: [{ field, message }] });
}

// Builds a 400 domain error with a banner messageCode.
function bannerBadRequest(errorCode, messageCode, message) {
  return new AppError({ httpStatus: 400, error: errorCode, messageCode, message, details: {} });
}

// Builds the 404 used whenever a banner id does not exist or was deleted.
function bannerNotFound() {
  return new NotFoundAppError({
    error: BannerErrorCode.NOT_FOUND,
    messageCode: BannerMessageCode.NOT_FOUND,
    message: 'Banner not found.',
    details: {},
  });
}

// Builds the 422 for dismissing a banner whose policy is not "always".
function bannerNotDismissible() {
  return new AppError({
    httpStatus: 422,
    error: BannerErrorCode.NOT_DISMISSIBLE,
    messageCode: BannerMessageCode.NOT_DISMISSIBLE,
    message: 'This banner cannot be dismissed.',
    details: {},
  });
}

// Builds the 400 for a link that is neither an in-app path nor an https URL.
function invalidLink() {
  return bannerBadRequest(
    BannerErrorCode.INVALID_LINK,
    BannerMessageCode.INVALID_LINK,
    'Link must be an in-app path starting with / or an https:// URL.',
  );
}

// Builds the 400 for an unsupported, oversized or foreign image.
function invalidImage(message) {
  return bannerBadRequest(BannerErrorCode.INVALID_IMAGE, BannerMessageCode.INVALID_IMAGE, message);
}

// Trims an optional text; blank or absent becomes null, longer than max is rejected.
function parseOptionalText(field, value, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalidField(field, `${field} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalidField(field, `${field} must be at most ${max} characters.`);
  return trimmed || null;
}

// Validates and trims the required title.
function parseTitle(title) {
  const trimmed = parseOptionalText('title', title, BANNER_TITLE_MAX);
  if (!trimmed) throw invalidField('title', 'Title is required.');
  return trimmed;
}

// Validates that a value is one of the allowed options.
function parseEnum(field, value, allowed) {
  if (!allowed.includes(value)) throw invalidField(field, `${field} must be one of: ${allowed.join(', ')}.`);
  return value;
}

// Validates a list whose items must all be allowed; returns it without duplicates.
function parseEnumList(field, values, allowed) {
  if (!Array.isArray(values) || values.some((value) => !allowed.includes(value))) {
    throw invalidField(field, `${field} items must be one of: ${allowed.join(', ')}.`);
  }
  return [...new Set(values)];
}

// Validates the target profiles; at least one is required.
function parseProfiles(profiles) {
  const parsed = parseEnumList('profiles', profiles, BANNER_PROFILES);
  if (parsed.length === 0) throw invalidField('profiles', 'At least one profile is required.');
  return parsed;
}

// Whether the link is an https URL with a host.
function isHttpsUrl(link) {
  if (!link.startsWith(BANNER_EXTERNAL_LINK_PREFIX)) return false;
  try {
    return Boolean(new URL(link).hostname);
  } catch {
    return false;
  }
}

// Whether the link is an in-app path; protocol-relative "//host" would leave the app (open redirect).
function isInternalPath(link) {
  return link.startsWith(BANNER_INTERNAL_LINK_PREFIX) && !link.startsWith(BANNER_PROTOCOL_RELATIVE_PREFIX);
}

// Validates the optional CTA link: an in-app path or an https URL.
function parseLinkUrl(linkUrl) {
  const link = parseOptionalText('linkUrl', linkUrl, BANNER_LINK_MAX);
  if (link === null) return null;
  if (UNSAFE_LINK_CHARACTERS.test(link)) throw invalidLink();
  if (!isInternalPath(link) && !isHttpsUrl(link)) throw invalidLink();
  return link;
}

// Validates an uploaded image key under the banners prefix.
function parseImageKey(imageKey) {
  if (imageKey === undefined || imageKey === null) return null;
  const isValid = typeof imageKey === 'string'
    && imageKey.startsWith(BANNER_KEY_PREFIX)
    && imageKey.length > BANNER_KEY_PREFIX.length
    && !imageKey.includes('..');
  if (!isValid) throw invalidImage('Invalid image key.');
  return imageKey;
}

// Parses an optional YYYY-MM-DD date into the Date stored in a @db.Date column.
function parseDateOnly(field, value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DATE_ONLY_REGEX.test(value)) {
    throw invalidField(field, `${field} must be a YYYY-MM-DD date.`);
  }
  return parseDateOnlyAsUtc(value);
}

// Validates the optional date window; end must not be before start.
function parseWindow({ startDate, endDate }) {
  const start = parseDateOnly('startDate', startDate);
  const end = parseDateOnly('endDate', endDate);
  if (start && end && formatDateOnly(end) < formatDateOnly(start)) {
    throw invalidField('endDate', 'endDate must be on or after startDate.');
  }
  return { startDate: start, endDate: end };
}

// Validates the link and its CTA label together; a link requires a label.
function parseCallToAction({ linkUrl, ctaLabel }) {
  const link = parseLinkUrl(linkUrl);
  const label = parseOptionalText('ctaLabel', ctaLabel, BANNER_CTA_LABEL_MAX);
  if (link && !label) throw invalidField('ctaLabel', 'ctaLabel is required when linkUrl is set.');
  return { linkUrl: link, ctaLabel: label };
}

// Validates a full create/replace payload into the stored banner columns.
function parseBannerInput(input) {
  return {
    title: parseTitle(input.title),
    description: parseOptionalText('description', input.description, BANNER_DESCRIPTION_MAX),
    type: parseEnum('type', input.type, BANNER_TYPES),
    imageKey: parseImageKey(input.imageKey),
    ...parseCallToAction(input),
    dismissPolicy: parseEnum('dismissPolicy', input.dismissPolicy, DISMISS_POLICIES),
    profiles: parseProfiles(input.profiles),
    planTiers: parseEnumList('planTiers', input.planTiers ?? [], PLATFORM_PLAN_TIER_ORDER),
    ...parseWindow(input),
    isActive: input.isActive ?? true,
  };
}

// Status of a banner on the given business-timezone day (YYYY-MM-DD).
function computeStatus(row, today) {
  if (!row.isActive) return BannerStatus.INACTIVE;
  if (row.startDate && formatDateOnly(row.startDate) > today) return BannerStatus.SCHEDULED;
  if (row.endDate && formatDateOnly(row.endDate) < today) return BannerStatus.EXPIRED;
  return BannerStatus.ACTIVE;
}

// Today in America/Sao_Paulo as YYYY-MM-DD.
function businessToday() {
  return formatDateOnly(todayInBusinessTz());
}

// Signed read URL of the banner image, or null when it has none.
function resolveImageUrl(s3, imageKey) {
  return imageKey ? s3.resolveUrl(imageKey, BANNER_IMAGE_URL_EXPIRES_SECONDS) : null;
}

// Maps a stored row to the admin shape with signed image, date-only window and status.
async function formatBannerForAdmin(s3, row, today = businessToday()) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    type: row.type,
    imageKey: row.imageKey,
    imageUrl: await resolveImageUrl(s3, row.imageKey),
    linkUrl: row.linkUrl,
    ctaLabel: row.ctaLabel,
    dismissPolicy: row.dismissPolicy,
    profiles: row.profiles,
    planTiers: row.planTiers,
    startDate: formatDateOnly(row.startDate),
    endDate: formatDateOnly(row.endDate),
    isActive: row.isActive,
    order: row.order,
    status: computeStatus(row, today),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// Maps a stored row to the consumer shape shown on the dashboard.
async function formatBannerForUser(s3, row) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    type: row.type,
    imageUrl: await resolveImageUrl(s3, row.imageKey),
    linkUrl: row.linkUrl,
    ctaLabel: row.ctaLabel,
    dismissPolicy: row.dismissPolicy,
  };
}

// Loads a non-deleted banner row or throws banner.notFound.
async function findBannerOrThrow(db, id) {
  const row = await db.appBanner.findFirst({ where: { id, ...NOT_DELETED } });
  if (!row) throw bannerNotFound();
  return row;
}

// Returns the order value that places a new banner last.
async function nextOrder(db) {
  const { _max } = await db.appBanner.aggregate({ where: NOT_DELETED, _max: { order: true } });
  return _max.order === null ? 0 : _max.order + 1;
}

/**
 * Creates a banner appended at the end of the list.
 * @returns {Promise<object>} The banner in the admin shape.
 */
export async function createBanner(db, s3, input, adminId) {
  const data = parseBannerInput(input);
  const order = await nextOrder(db);
  const row = await db.appBanner.create({ data: { ...data, order, createdById: adminId } });
  return formatBannerForAdmin(s3, row);
}

// Lists every non-deleted banner by order, in the admin shape.
export async function listBannersForAdmin(db, s3) {
  const rows = await db.appBanner.findMany({ where: NOT_DELETED, orderBy: { order: 'asc' } });
  const today = businessToday();
  return Promise.all(rows.map((row) => formatBannerForAdmin(s3, row, today)));
}

// Replaces every editable field of a banner, keeping its order; throws banner.notFound.
export async function updateBanner(db, s3, id, input) {
  await findBannerOrThrow(db, id);
  const data = parseBannerInput(input);
  const row = await db.appBanner.update({ where: { id }, data });
  return formatBannerForAdmin(s3, row);
}

// Soft-deletes a banner; throws banner.notFound when missing or already deleted.
export async function deleteBanner(db, id) {
  await findBannerOrThrow(db, id);
  await db.appBanner.update({ where: { id }, data: { deletedAt: new Date() } });
}

// Ensures ids is exactly the set of non-deleted banner ids, without duplicates.
async function assertExactBannerSet(db, ids) {
  const existing = await db.appBanner.findMany({ where: NOT_DELETED, select: { id: true } });
  const existingIds = new Set(existing.map((row) => row.id));
  const isExactSet = Array.isArray(ids)
    && ids.length > 0
    && ids.length === existingIds.size
    && new Set(ids).size === ids.length
    && ids.every((id) => existingIds.has(id));
  if (!isExactSet) {
    throw bannerBadRequest(
      BannerErrorCode.REORDER_MISMATCH,
      BannerMessageCode.REORDER_MISMATCH,
      'ids must contain every banner id exactly once.',
    );
  }
}

/**
 * Sets each banner order to its 0-based position in ids, in one transaction.
 * @returns {Promise<object[]>} The admin list in the new order.
 */
export async function reorderBanners(db, s3, ids) {
  await assertExactBannerSet(db, ids);

  // why: updating in sorted id order keeps lock acquisition consistent between concurrent reorders
  const indexById = new Map(ids.map((id, index) => [id, index]));
  const lockOrder = [...ids].sort();
  await withDeadlockRetry(() => db.$transaction(async (tx) => {
    for (const id of lockOrder) {
      await tx.appBanner.update({ where: { id }, data: { order: indexById.get(id) } });
    }
  }));

  return listBannersForAdmin(db, s3);
}

// Validates the declared image upload, returning its file extension.
function imageExtensionFor({ contentType, size }) {
  const extension = Object.hasOwn(BANNER_MIME_TO_EXTENSION, contentType)
    ? BANNER_MIME_TO_EXTENSION[contentType]
    : null;
  if (!extension) throw invalidImage('Unsupported image type. Use JPEG, PNG or WebP.');
  if (!Number.isInteger(size) || size <= 0) throw invalidField('size', 'size must be a positive integer.');
  if (size > BANNER_MAX_IMAGE_BYTES) throw invalidImage('Image exceeds the 2 MB limit.');
  return extension;
}

// Returns a presigned PUT URL and the banners/ key to send later as imageKey.
export async function createBannerUploadUrl(s3, { contentType, size }) {
  const extension = imageExtensionFor({ contentType, size });
  const key = `${BANNER_KEY_PREFIX}${randomUUID()}.${extension}`;
  const uploadUrl = await s3.getSignedPutUrl({
    key,
    contentType,
    contentLength: size,
    expiresIn: BANNER_UPLOAD_URL_EXPIRES_SECONDS,
  });
  return { uploadUrl, key };
}

// Effective plan tier of a user with the trainer role, or null without trainer profile.
async function resolveTrainerTier(db, userId) {
  const trainer = await db.trainer.findUnique({ where: { userId }, select: { id: true } });
  if (!trainer) return null;
  const plan = await getTrainerPlan(db, trainer.id);
  return plan.tier;
}

// Active, in-window banners whose profiles intersect the user's, minus "always" banners the user dismissed.
function findCandidateBanners(db, userId, profiles) {
  const today = todayInBusinessTz();
  return db.appBanner.findMany({
    where: {
      ...NOT_DELETED,
      isActive: true,
      profiles: { hasSome: profiles },
      AND: [
        { OR: [{ startDate: null }, { startDate: { lte: today } }] },
        { OR: [{ endDate: null }, { endDate: { gte: today } }] },
        { OR: [{ dismissPolicy: { in: NON_PERSISTENT_DISMISS_POLICIES } }, { dismissals: { none: { userId } } }] },
      ],
    },
    orderBy: { order: 'asc' },
  });
}

// Keeps all-plan banners and, for trainers, banners targeting their effective tier.
async function filterByPlanTier(db, user, rows) {
  const needsTier = rows.some((row) => row.planTiers.length > 0) && user.roles.includes(Roles.TRAINER);
  const tier = needsTier ? await resolveTrainerTier(db, user.id) : null;
  return rows.filter((row) => row.planTiers.length === 0 || (tier !== null && row.planTiers.includes(tier)));
}

/**
 * Lists the banners the user should see on the dashboard.
 * @returns {Promise<{ items: object[] }>} Consumer-shaped banners ordered by order asc.
 */
export async function listBannersForUser(db, s3, user) {
  const roles = Array.isArray(user.roles) ? user.roles : [];
  const profiles = BANNER_PROFILES.filter((profile) => roles.includes(profile));
  if (profiles.length === 0) return { items: [] };

  const candidates = await findCandidateBanners(db, user.id, profiles);
  const visible = await filterByPlanTier(db, { id: user.id, roles }, candidates);
  return { items: await Promise.all(visible.map((row) => formatBannerForUser(s3, row))) };
}

// Records that the user dismissed an "always" banner; idempotent.
export async function dismissBanner(db, bannerId, userId) {
  const banner = await findBannerOrThrow(db, bannerId);
  if (banner.dismissPolicy !== BannerDismissPolicy.ALWAYS) throw bannerNotDismissible();
  await db.appBannerDismissal.upsert({
    where: { bannerId_userId: { bannerId, userId } },
    create: { bannerId, userId },
    update: {},
  });
}
