import {
  errorResponseSchema,
  badRequestErrorResponseSchema,
} from './error-response.schema.js';
import {
  BannerType,
  BannerDismissPolicy,
  BannerStatus,
  BANNER_PROFILES,
  BANNER_TITLE_MAX,
  BANNER_DESCRIPTION_MAX,
  BANNER_CTA_LABEL_MAX,
  BANNER_LINK_MAX,
} from '../../src/constants/app-banner.js';
import { PLATFORM_PLAN_TIER_ORDER } from '../../src/constants/platform-plan.js';

const bannerTypeValues = Object.values(BannerType);
const dismissPolicyValues = Object.values(BannerDismissPolicy);
const bannerStatusValues = Object.values(BannerStatus);

const adminBannerSchema = {
  type: 'object',
  required: [
    'id', 'title', 'description', 'type', 'imageKey', 'imageUrl', 'linkUrl', 'ctaLabel', 'dismissPolicy',
    'profiles', 'planTiers', 'startDate', 'endDate', 'isActive', 'order', 'status', 'createdAt', 'updatedAt',
  ],
  properties: {
    id: { type: 'string', format: 'uuid' },
    title: { type: 'string' },
    description: { type: 'string', nullable: true },
    type: { type: 'string', enum: bannerTypeValues },
    imageKey: { type: 'string', nullable: true },
    imageUrl: { type: 'string', nullable: true },
    linkUrl: { type: 'string', nullable: true },
    ctaLabel: { type: 'string', nullable: true },
    dismissPolicy: { type: 'string', enum: dismissPolicyValues },
    profiles: { type: 'array', items: { type: 'string', enum: [...BANNER_PROFILES] } },
    planTiers: { type: 'array', items: { type: 'string', enum: [...PLATFORM_PLAN_TIER_ORDER] } },
    startDate: { type: 'string', format: 'date', nullable: true },
    endDate: { type: 'string', format: 'date', nullable: true },
    isActive: { type: 'boolean' },
    order: { type: 'integer' },
    status: { type: 'string', enum: bannerStatusValues },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
  additionalProperties: false,
};

const adminBannerListSchema = {
  type: 'object',
  required: ['items'],
  properties: { items: { type: 'array', items: adminBannerSchema } },
  additionalProperties: false,
};

const userBannerSchema = {
  type: 'object',
  required: ['id', 'title', 'description', 'type', 'imageUrl', 'linkUrl', 'ctaLabel', 'dismissPolicy'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    title: { type: 'string' },
    description: { type: 'string', nullable: true },
    type: { type: 'string', enum: bannerTypeValues },
    imageUrl: { type: 'string', nullable: true },
    linkUrl: { type: 'string', nullable: true },
    ctaLabel: { type: 'string', nullable: true },
    dismissPolicy: { type: 'string', enum: dismissPolicyValues },
  },
  additionalProperties: false,
};

const bannerBody = {
  type: 'object',
  required: ['title', 'type', 'dismissPolicy', 'profiles'],
  properties: {
    title: { type: 'string', minLength: 1, maxLength: BANNER_TITLE_MAX },
    description: { type: 'string', maxLength: BANNER_DESCRIPTION_MAX, nullable: true },
    type: { type: 'string', enum: bannerTypeValues },
    imageKey: { type: 'string', nullable: true },
    linkUrl: { type: 'string', maxLength: BANNER_LINK_MAX, nullable: true },
    ctaLabel: { type: 'string', maxLength: BANNER_CTA_LABEL_MAX, nullable: true },
    dismissPolicy: { type: 'string', enum: dismissPolicyValues },
    profiles: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: { type: 'string', enum: [...BANNER_PROFILES] },
    },
    planTiers: {
      type: 'array',
      uniqueItems: true,
      items: { type: 'string', enum: [...PLATFORM_PLAN_TIER_ORDER] },
      description: 'Empty = every plan. Only trainers have a plan tier.',
    },
    startDate: { type: 'string', format: 'date', nullable: true },
    endDate: { type: 'string', format: 'date', nullable: true },
    isActive: { type: 'boolean' },
  },
  additionalProperties: false,
};

const bannerIdParams = {
  type: 'object',
  required: ['bannerId'],
  properties: { bannerId: { type: 'string', format: 'uuid' } },
};

const authErrors = {
  401: errorResponseSchema,
  403: errorResponseSchema,
  429: errorResponseSchema,
  500: errorResponseSchema,
};

export const listBannersAdminSchema = {
  tags: ['Banners - Admin'],
  summary: 'List all non-deleted banners by order, with computed status (admin)',
  security: [{ bearerAuth: [] }],
  response: { 200: adminBannerListSchema, ...authErrors },
};

export const createBannerSchema = {
  tags: ['Banners - Admin'],
  summary: 'Create a dashboard banner appended at the end of the list (admin)',
  security: [{ bearerAuth: [] }],
  body: bannerBody,
  response: { 201: adminBannerSchema, 400: badRequestErrorResponseSchema, ...authErrors },
};

export const updateBannerSchema = {
  tags: ['Banners - Admin'],
  summary: 'Replace every field of a banner, keeping its order (admin)',
  security: [{ bearerAuth: [] }],
  params: bannerIdParams,
  body: bannerBody,
  response: {
    200: adminBannerSchema,
    400: badRequestErrorResponseSchema,
    404: errorResponseSchema,
    ...authErrors,
  },
};

export const deleteBannerSchema = {
  tags: ['Banners - Admin'],
  summary: 'Soft-delete a banner (admin)',
  security: [{ bearerAuth: [] }],
  params: bannerIdParams,
  response: { 204: { type: 'null' }, 400: badRequestErrorResponseSchema, 404: errorResponseSchema, ...authErrors },
};

export const reorderBannersSchema = {
  tags: ['Banners - Admin'],
  summary: 'Reorder banners; ids must list every non-deleted banner exactly once (admin)',
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    required: ['ids'],
    properties: { ids: { type: 'array', items: { type: 'string' } } },
    additionalProperties: false,
  },
  response: { 200: adminBannerListSchema, 400: badRequestErrorResponseSchema, ...authErrors },
};

export const createBannerUploadUrlSchema = {
  tags: ['Banners - Admin'],
  summary: 'Get a presigned PUT URL to upload a banner image (JPEG, PNG or WebP up to 2 MB) (admin)',
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    required: ['contentType', 'size'],
    properties: {
      contentType: { type: 'string' },
      size: { type: 'integer', description: 'File size in bytes' },
    },
    additionalProperties: false,
  },
  response: {
    200: {
      type: 'object',
      required: ['uploadUrl', 'key'],
      properties: {
        uploadUrl: { type: 'string' },
        key: { type: 'string' },
      },
      additionalProperties: false,
    },
    400: badRequestErrorResponseSchema,
    ...authErrors,
  },
};

export const listBannersSchema = {
  tags: ['Banners'],
  summary: 'List the banners the logged user should see on the dashboard',
  security: [{ bearerAuth: [] }],
  response: {
    200: {
      type: 'object',
      required: ['items'],
      properties: { items: { type: 'array', items: userBannerSchema } },
      additionalProperties: false,
    },
    ...authErrors,
  },
};

export const dismissBannerSchema = {
  tags: ['Banners'],
  summary: 'Dismiss a banner for good (only dismissPolicy "always"); idempotent',
  security: [{ bearerAuth: [] }],
  params: bannerIdParams,
  response: {
    204: { type: 'null' },
    400: badRequestErrorResponseSchema,
    404: errorResponseSchema,
    422: errorResponseSchema,
    ...authErrors,
  },
};
