import { errorResponseSchema, badRequestErrorResponseSchema } from './error-response.schema.js';
import {
  PLATFORM_PLAN_TIERS,
  PAID_TIERS,
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  GUARANTEE_REASONS,
  TIER_CHANGE_KINDS,
} from '../../src/constants/platform-plan.js';

const tierValues = Object.values(PLATFORM_PLAN_TIERS);
const billingTypeValues = Object.values(ASAAS_BILLING_TYPES);
const billingCycleValues = Object.values(ASAAS_CYCLES);
const MAX_TAX_ID_LENGTH = 18;
const MAX_ACTIVE_STUDENT_IDS = 5000;
const NULLABLE_STRING = { type: 'string', nullable: true };
const NULLABLE_DATE_TIME = { type: 'string', format: 'date-time', nullable: true };
const NULLABLE_TIER = { type: 'string', enum: [...tierValues, null], nullable: true };
const REQUESTED_TIER = {
  type: 'string',
  enum: [...PAID_TIERS],
  description: 'PLATINUM is no longer sold (merged into PRO); it stays accepted by the schema and is refused with 400 platformPlan.invalidTier',
};

// Start of the current billing period, as stored; shared by GET /trainer/platform-plan and /me.platformPlan.
export const platformPlanPeriodStartSchema = {
  ...NULLABLE_DATE_TIME,
  description: 'Start of the billing period the last confirmed charge paid for; in the future for a BETA trainer who paid before the due date',
};

// Billing fields added to the plan by platform subscriptions; shared by GET /trainer/platform-plan and /me.platformPlan.
export const platformPlanBillingProperties = {
  billingEnabled: { type: 'boolean', description: 'Whether platform billing (PLATFORM_BILLING_ENABLED) is on' },
  billingCycle: { type: 'string', enum: [...billingCycleValues, null], nullable: true },
  priceAmount: { type: 'number', nullable: true, description: 'What the trainer pays per cycle, in BRL' },
  trialEndsAt: NULLABLE_DATE_TIME,
  betaEndsAt: { ...NULLABLE_DATE_TIME, description: 'Only for tier BETA when BETA_END_DATE is configured' },
  pendingTier: { ...NULLABLE_TIER, description: 'Scheduled downgrade, upgrade awaiting its prorated charge, or (tier BETA) plan bought during the beta that starts on currentPeriodStart' },
  founder: {
    type: 'object',
    properties: {
      eligible: { type: 'boolean' },
      active: { type: 'boolean', description: 'Subscribed at the founder price' },
      discountPercent: { type: 'number' },
      expiresAt: { ...NULLABLE_DATE_TIME, description: 'null while subscribed at the founder price, or when not eligible' },
    },
  },
  paymentMethod: {
    type: 'object',
    nullable: true,
    properties: { billingType: { type: 'string', enum: billingTypeValues } },
  },
  guarantee: {
    type: 'object',
    description: '7-day money-back guarantee of the first payment; always not eligible while platform billing is off',
    properties: {
      eligible: { type: 'boolean', description: 'Whether cancelling now refunds the first payment and ends the plan at once' },
      endsAt: { ...NULLABLE_DATE_TIME, description: 'When the guarantee ends (7 days after the first payment); null when there is no single paid first payment' },
    },
  },
};

const paymentLinkProperties = {
  checkoutUrl: { ...NULLABLE_STRING, description: 'Invoice page of the charge; null while Asaas has not generated it' },
  qrCode: { ...NULLABLE_STRING, description: 'Pix QR code, base64 PNG' },
  pixCopyPaste: { ...NULLABLE_STRING, description: 'Pix copy-and-paste code' },
};

const authHeaders = {
  type: 'object',
  required: ['authorization'],
  properties: {
    authorization: { type: 'string', description: 'Bearer access token' },
  },
};

// ─── Shared shapes ─────────────────────────────────────────────────────────────

const aiUsageByStudentSchema = {
  type: 'object',
  properties: {
    studentId: { type: 'string', format: 'uuid' },
    actions: { type: 'integer', minimum: 0 },
    cap: { type: ['integer', 'null'] },
  },
};

const usageSchema = {
  type: 'object',
  properties: {
    aiActions: {
      type: 'object',
      properties: {
        total: { type: 'integer', minimum: 0 },
        cap: { type: ['integer', 'null'], description: 'null means unlimited' },
        byStudent: { type: 'array', items: aiUsageByStudentSchema },
      },
    },
    students: {
      type: 'object',
      properties: {
        active: { type: 'integer', minimum: 0 },
        blocked: { type: 'integer', minimum: 0, description: 'students linked to the trainer but paused on the plan' },
        cap: { type: ['integer', 'null'], description: 'null means unlimited' },
      },
    },
  },
};

const limitsSchema = {
  type: 'object',
  properties: {
    studentCap: { type: ['integer', 'null'] },
    aiActionsPerStudent: { type: ['integer', 'null'] },
    aiActionsTrainerCap: { type: ['integer', 'null'] },
    branding: { type: 'boolean' },
    championships: { type: 'boolean' },
  },
};

const platformPlanResponseSchema = {
  type: 'object',
  properties: {
    tier: { type: 'string', enum: tierValues },
    status: { type: 'string' },
    currentPeriodStart: platformPlanPeriodStartSchema,
    currentPeriodEnd: { type: 'string', format: 'date-time', nullable: true },
    cancelAtPeriodEnd: { type: 'boolean' },
    ...platformPlanBillingProperties,
    checkoutPending: { type: 'boolean', description: 'Whether a checkout is open and its first charge not paid yet' },
    guaranteeReason: {
      type: 'string',
      enum: [...Object.values(GUARANTEE_REASONS), null],
      nullable: true,
      description:
        'Why the 7-day guarantee does not refund a plan that was paid, the first that applies in this order: another payment was ever paid (OTHER_PAYMENT), the 7 days are over (WINDOW_ENDED), too many iArnold actions (AI_ACTIONS_EXCEEDED) or messages (AI_MESSAGES_EXCEEDED) since paying; null while eligible or when nothing was paid',
    },
    limits: limitsSchema,
    usage: usageSchema,
  },
};

// ─── GET /trainer/platform-plan ────────────────────────────────────────────────

export const getPlatformPlanSchema = {
  tags: ['Platform Plan'],
  summary: 'Get current platform plan and usage',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  response: {
    200: platformPlanResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── POST /trainer/platform-plan/checkout ─────────────────────────────────────

export const checkoutSchema = {
  tags: ['Platform Plan'],
  summary: 'Create a checkout for a platform plan',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['tier', 'billingType'],
    additionalProperties: false,
    properties: {
      tier: REQUESTED_TIER,
      billingType: { type: 'string', enum: billingTypeValues },
      billingCycle: { type: 'string', enum: billingCycleValues, description: 'Defaults to MONTHLY' },
      cpfCnpj: {
        type: 'string',
        maxLength: MAX_TAX_ID_LENGTH,
        description: 'CPF or CNPJ, digits or formatted. Required with platform billing on when none is stored (400 platformPlan.invalidTaxId).',
      },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        ...paymentLinkProperties,
        dueDate: { type: 'string', format: 'date' },
        firstChargeDate: { type: 'string', format: 'date', description: 'Day of the first charge (deferred for BETA trainers)' },
        amount: { type: 'number' },
        billingCycle: { type: 'string', enum: billingCycleValues },
        subscriptionId: { type: 'string' },
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── POST /trainer/platform-plan/cancel ───────────────────────────────────────

export const cancelPlanSchema = {
  tags: ['Platform Plan'],
  summary: 'Schedule cancellation at next renewal',
  description:
    'Schedules the cancellation for the end of the paid period. With platform billing on and inside the 7-day guarantee (guarantee.eligible), the first payment is refunded and the plan ends at once instead.',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  response: {
    200: {
      type: 'object',
      properties: {
        cancelAtPeriodEnd: { type: 'boolean', description: 'false when the plan ended now (refund under the guarantee, or an unpaid checkout dropped)' },
        refunded: { type: 'boolean', description: 'Whether the first payment was refunded under the 7-day guarantee; absent with platform billing off and when an unpaid checkout was dropped' },
      },
    },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
    502: errorResponseSchema,
  },
};

// ─── POST /trainer/platform-plan/change ───────────────────────────────────────

export const changePlanSchema = {
  tags: ['Platform Plan'],
  summary: 'Upgrade or downgrade plan tier',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['tier'],
    additionalProperties: false,
    properties: {
      tier: REQUESTED_TIER,
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        tier: { type: 'string', enum: tierValues, description: 'Tier in force after the call' },
        pendingTier: NULLABLE_TIER,
        ...paymentLinkProperties,
        amount: { type: 'number', description: 'Prorated charge of an upgrade' },
        effectiveAt: { ...NULLABLE_DATE_TIME, description: 'When a scheduled downgrade takes effect' },
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── GET /trainer/platform-plan/change/preview ────────────────────────────────

export const previewPlanChangeSchema = {
  tags: ['Platform Plan'],
  summary: 'Preview an upgrade or downgrade of the plan tier',
  description:
    'Answers what POST /trainer/platform-plan/change would do for the tier, with the same refusals, without charging or changing anything. Asking for the current tier answers 409 even while a change is pending. Answers 404 while platform billing is off.',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  querystring: {
    type: 'object',
    required: ['tier'],
    additionalProperties: false,
    properties: {
      tier: REQUESTED_TIER,
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        tier: { type: 'string', enum: [...PAID_TIERS], description: 'Tier asked for' },
        kind: { type: 'string', enum: Object.values(TIER_CHANGE_KINDS) },
        amount: {
          type: 'number',
          nullable: true,
          description: 'Prorated charge POST /change would create for an upgrade (0 when it is below the Asaas minimum and the upgrade applies at once); null for a downgrade',
        },
        effectiveAt: {
          type: 'string',
          format: 'date',
          nullable: true,
          description: 'São Paulo day (YYYY-MM-DD): today for an upgrade, the renewal day for a downgrade',
        },
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── GET /trainer/platform-plan/catalog ───────────────────────────────────────

const catalogPriceSchema = {
  type: 'object',
  properties: {
    listAmount: { type: 'number' },
    amount: { type: 'number', description: 'What this trainer pays (founder price when it applies)' },
  },
};

export const getPlanCatalogSchema = {
  tags: ['Platform Plan'],
  summary: 'List the purchasable plans with the prices of this trainer',
  description: 'Answers 404 while platform billing is off.',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  response: {
    200: {
      type: 'object',
      properties: {
        trialDays: { type: 'integer' },
        plans: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              tier: { type: 'string', enum: [...PAID_TIERS] },
              founderApplied: { type: 'boolean' },
              monthly: catalogPriceSchema,
              yearly: catalogPriceSchema,
              limits: {
                type: 'object',
                properties: {
                  studentCap: { type: ['integer', 'null'] },
                  aiActionsPerStudent: { type: ['integer', 'null'] },
                  aiActionsTrainerCap: { type: ['integer', 'null'] },
                },
              },
            },
          },
        },
      },
    },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── GET /trainer/platform-plan/payments ──────────────────────────────────────

export const listPlanPaymentsSchema = {
  tags: ['Platform Plan'],
  summary: 'List the charges of the platform subscription, newest first',
  description: 'Answers 404 while platform billing is off.',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  response: {
    200: {
      type: 'object',
      properties: {
        payments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              description: { type: 'string' },
              amount: { type: 'number' },
              billingType: { type: 'string', enum: billingTypeValues },
              status: { type: 'string' },
              dueDate: { type: 'string', format: 'date' },
              paidAt: NULLABLE_DATE_TIME,
              invoiceUrl: NULLABLE_STRING,
            },
          },
        },
      },
    },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── PUT /trainer/platform-plan/active-students ───────────────────────────────

export const setActiveStudentsSchema = {
  tags: ['Platform Plan'],
  summary: 'Choose which students stay active on the plan',
  description: 'Exactly the given students become active; the others are paused. Answers 404 while platform billing is off.',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['studentIds'],
    additionalProperties: false,
    properties: {
      studentIds: { type: 'array', maxItems: MAX_ACTIVE_STUDENT_IDS, items: { type: 'string', format: 'uuid' } },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        active: { type: 'integer', minimum: 0 },
        blocked: { type: 'integer', minimum: 0 },
        cap: { type: ['integer', 'null'], description: 'null means unlimited' },
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};
