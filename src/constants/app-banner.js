import { Roles } from './roles.js';

export const BannerType = Object.freeze({
  INFO: 'info',
  WARNING: 'warning',
  DANGER: 'danger',
  PROMO: 'promo',
  FEATURE: 'feature',
});

export const BannerDismissPolicy = Object.freeze({
  NEVER: 'never',
  SESSION: 'session',
  ALWAYS: 'always',
});

export const BannerStatus = Object.freeze({
  ACTIVE: 'active',
  SCHEDULED: 'scheduled',
  EXPIRED: 'expired',
  INACTIVE: 'inactive',
});

export const BANNER_PROFILES = Object.freeze([Roles.TRAINER, Roles.NUTRITIONIST]);

export const BannerErrorCode = Object.freeze({
  NOT_FOUND: 'BANNER_NOT_FOUND',
  NOT_DISMISSIBLE: 'BANNER_NOT_DISMISSIBLE',
  INVALID_LINK: 'BANNER_INVALID_LINK',
  INVALID_IMAGE: 'BANNER_INVALID_IMAGE',
  REORDER_MISMATCH: 'BANNER_REORDER_MISMATCH',
});

export const BannerMessageCode = Object.freeze({
  NOT_FOUND: 'banner.notFound',
  NOT_DISMISSIBLE: 'banner.notDismissible',
  INVALID_LINK: 'banner.invalidLink',
  INVALID_IMAGE: 'banner.invalidImage',
  REORDER_MISMATCH: 'banner.reorderMismatch',
});

export const BANNER_TITLE_MAX = 120;
export const BANNER_DESCRIPTION_MAX = 500;
export const BANNER_CTA_LABEL_MAX = 40;
export const BANNER_LINK_MAX = 2048;
export const BANNER_INTERNAL_LINK_PREFIX = '/';
export const BANNER_EXTERNAL_LINK_PREFIX = 'https://';
export const BANNER_PROTOCOL_RELATIVE_PREFIX = '//';

export const BANNER_KEY_PREFIX = 'banners/';
export const BANNER_MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const BANNER_UPLOAD_URL_EXPIRES_SECONDS = 15 * 60;
export const BANNER_IMAGE_URL_EXPIRES_SECONDS = 24 * 60 * 60;

export const BANNER_MIME_TO_EXTENSION = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
});
