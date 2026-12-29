import { badRequestErrorResponseSchema, errorResponseSchema } from './error-response.schema.js';
import { i18nField, i18nArrayField } from '../../src/i18n/schema-helpers.js';
import { StudentInviteOutcome } from '../../src/constants/student-invite.js';
import { studentInviteSchema } from './student-invite-route.schema.js';

const trainerProfileResponseSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    birthDate: { type: 'string', nullable: true, description: 'Date-only string (YYYY-MM-DD)' },
    avatarUrl: { type: 'string', nullable: true },
    professionalDocument: { type: 'string', nullable: true },
    gymName: { type: 'string', nullable: true },
    notes: { type: 'string', nullable: true },
    ...i18nField('serviceMode', 'trainerServiceMode', { nullable: true }),
    address: {
      type: 'object',
      nullable: true,
      properties: {
        id: { type: 'string', format: 'uuid' },
        line1: { type: 'string', nullable: true },
        line2: { type: 'string', nullable: true },
        neighborhood: { type: 'string', nullable: true },
        city: { type: 'string', nullable: true },
        state: { type: 'string', nullable: true },
        stateCode: { type: 'string', nullable: true },
        country: { type: 'string', nullable: true },
        countryCode: { type: 'string', nullable: true },
        postalCode: { type: 'string', nullable: true },
      },
      additionalProperties: true,
    },
    socialNetworks: {
      type: 'object',
      nullable: true,
      properties: {
        instagram: { type: 'string', nullable: true },
        whatsapp: { type: 'string', nullable: true },
        x: { type: 'string', nullable: true },
        threads: { type: 'string', nullable: true },
        youtube: { type: 'string', nullable: true },
        linkedin: { type: 'string', nullable: true },
        facebook: { type: 'string', nullable: true },
      },
      additionalProperties: true,
    },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  },
  additionalProperties: true,
};

export const getTrainerSchema = {
  tags: ['trainer'],
  summary: 'Get the authenticated trainer profile',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  response: {
    200: trainerProfileResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

const trainerListItemSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    avatarUrl: { type: 'string', nullable: true },
    ...i18nField('serviceMode', 'trainerServiceMode', { nullable: true }),
    address: {
      type: 'object',
      nullable: true,
      properties: {
        city: { type: 'string', nullable: true },
        state: { type: 'string', nullable: true },
        country: { type: 'string', nullable: true },
      },
    },
    socialNetworks: {
      type: 'object',
      nullable: true,
      additionalProperties: true,
    },
  },
};

export const listTrainersSchema = {
  tags: ['trainer'],
  summary: 'List all active trainers',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  response: {
    200: {
      type: 'array',
      items: trainerListItemSchema,
    },
    401: errorResponseSchema,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// Private phone of a linked student (users.phone), only on the trainer's roster and student detail
const studentPhoneFieldSchema = {
  type: 'string',
  nullable: true,
  description: 'Student phone in E.164 (e.g. "+5511999998888"), null when not informed. Never on search or link responses.',
};

const studentItemSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    email: { type: 'string', format: 'email' },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    avatarUrl: { type: 'string', nullable: true },
    adherence: {
      type: 'number',
      nullable: true,
      minimum: 0,
      maximum: 100,
      description: 'Aderência do mês corrente: completed/expected × 100, capped at 100. Always calendar month, ignores any period filter.',
    },
    adherenceCompleted: {
      type: 'integer',
      nullable: true,
      description: 'Number of completed sessions in the current calendar month. null when the student has no active protocol or expected = 0.',
    },
    adherenceExpected: {
      type: 'integer',
      nullable: true,
      description: 'Number of expected sessions in the current calendar month (up to now). null when the student has no active protocol or expected = 0.',
    },
    adherenceMonth: {
      type: 'string',
      description: 'Start date (YYYY-MM-01) of the month this adherence refers to.',
    },
    // Denormalized hot-path fields (kept fresh by write-time hooks).
    lastWorkoutAt: { type: 'string', format: 'date-time', nullable: true },
    currentPrLoad: { type: 'number', nullable: true },
    currentPrAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

// Extended shape returned ONLY by GET /trainer/students (trainer-service.js
// listStudents). Do NOT spread `ready`/`blockers` into searchStudentsSchema or
// linkStudentSchema below — searchStudents is a latency-sensitive typeahead
// path and intentionally does not run the extra readiness queries, and
// linkStudentByEmail returning blockers would be new, unrequested scope.
// Keeping this as a separate schema (instead of adding the fields to the
// shared studentItemSchema) is what keeps that contract true — see
// computeStudentBlockers()/listStudents() in trainer-service.js.
const studentListItemSchema = {
  type: 'object',
  properties: {
    ...studentItemSchema.properties,
    phone: studentPhoneFieldSchema,
    ready: {
      type: 'boolean',
      description: 'true when blockers is empty — the student is fully operational.',
    },
    ...i18nArrayField('blockers', 'studentBlocker'),
    ...i18nField('billingStatus', 'billingStatus'),
  },
};

export const patchTrainerSchema = {
  tags: ['trainer'],
  summary: 'Update trainer profile',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      trainer: {
        type: 'object',
        additionalProperties: true,
        description: 'Trainer profile fields to update',
        properties: {
          firstName: { type: 'string', description: 'Trainer first name (stored on user)' },
          lastName: { type: 'string', description: 'Trainer last name (stored on user)' },
          birthDate: { type: 'string', format: 'date', description: 'Birth date (YYYY-MM-DD, stored on user)' },
          avatar: { type: 'string', description: 'Avatar URL (stored on user)' },
          professionalDocument: { type: 'string', description: 'Professional registration/document' },
          gymName: { type: 'string', description: 'Gym or organization name' },
          notes: { type: 'string', description: 'Internal notes about the trainer' },
          serviceMode: {
            type: 'string',
            nullable: true,
            description: 'Service mode offered by the trainer',
            enum: ['online', 'in_person', 'hybrid'],
          },
        },
      },
      address: { 
        type: 'object', 
        additionalProperties: false,
        description: 'Address information',
        properties: {
          line1: { type: 'string', description: 'Primary street address line' },
          line2: { type: 'string', nullable: true, description: 'Secondary address line (apt, suite, etc.)' },
          neighborhood: { type: 'string', nullable: true, description: 'Neighborhood or district' },
          city: { type: 'string', nullable: true, description: 'City name' },
          state: { type: 'string', nullable: true, description: 'State or province name' },
          stateCode: { type: 'string', nullable: true, description: 'State or province code (e.g., "SP", "CA")' },
          country: { type: 'string', nullable: true, description: 'Country name' },
          countryCode: { type: 'string', nullable: true, description: 'ISO country code (e.g., "BR", "US")' },
          postalCode: { type: 'string', nullable: true, description: 'Postal or ZIP code' },
        },
      },
      socials: {
        type: 'object',
        additionalProperties: false,
        description: 'Social media profiles',
        properties: {
          instagram: { type: 'string', nullable: true, description: 'Instagram handle or URL' },
          whatsapp: { type: 'string', nullable: true, description: 'WhatsApp phone number' },
          youtube: { type: 'string', nullable: true, description: 'YouTube channel URL' },
          x: { type: 'string', nullable: true, description: 'X (Twitter) handle or URL' },
          threads: { type: 'string', nullable: true, description: 'Threads handle or URL' },
          linkedin: { type: 'string', nullable: true, description: 'LinkedIn profile URL' },
          facebook: { type: 'string', nullable: true, description: 'Facebook profile URL' },
        },
      },
    },
  },
  response: {
    200: { type: 'object', additionalProperties: true },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    409: errorResponseSchema,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const listStudentsSchema = {
  tags: ['trainer'],
  summary: 'List students linked to the authenticated trainer',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  response: {
    200: {
      type: 'array',
      items: studentListItemSchema,
    },
    401: errorResponseSchema,
    403: errorResponseSchema,
    409: errorResponseSchema,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const searchStudentsSchema = {
  tags: ['trainer'],
  summary: 'Search linked students by name or email',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  querystring: {
    type: 'object',
    additionalProperties: false,
    required: ['q'],
    properties: {
      q: {
        type: 'string',
        minLength: 2,
        maxLength: 100,
        description: 'Search text used for fuzzy match over student name and email',
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        default: 10,
        description: 'Maximum number of students returned',
      },
    },
  },
  response: {
    200: {
      type: 'array',
      items: studentItemSchema,
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    409: errorResponseSchema,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const getLinkedStudentSchema = {
  tags: ['trainer'],
  summary: 'Get the basic profile of one student linked to the authenticated trainer',
  description:
    'Includes lastWorkoutAt (ISO timestamp of the latest finished workout session, null if none). ' +
    'Returns 404 (messageCode student.notLinked) when the student is not linked to this trainer ' +
    'or the student account was deleted.',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  params: {
    type: 'object',
    required: ['studentId'],
    properties: {
      studentId: {
        type: 'string',
        format: 'uuid',
        description: 'UUID (User.id) of the student',
      },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        id: { type: 'string', format: 'uuid' },
        email: { type: 'string', format: 'email' },
        firstName: { type: 'string', nullable: true },
        lastName: { type: 'string', nullable: true },
        avatarUrl: { type: 'string', nullable: true },
        phone: studentPhoneFieldSchema,
        activeOnPlan: { type: 'boolean' },
        linkedAt: { type: 'string', format: 'date-time' },
        lastWorkoutAt: { type: 'string', format: 'date-time', nullable: true },
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const unlinkStudentSchema = {
  tags: ['trainer'],
  summary: 'Unlink a student from the authenticated trainer',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  params: {
    type: 'object',
    required: ['studentId'],
    properties: {
      studentId: {
        type: 'string',
        format: 'uuid',
        description: 'UUID of the student to unlink',
      },
    },
  },
  response: {
    204: { type: 'null', description: 'Student successfully unlinked' },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const linkStudentSchema = {
  tags: ['trainer'],
  summary: 'Invite a student by email (legacy direct link; same flow as POST /trainer/student-invites)',
  description:
    'Never links directly any more: runs the invite flow of POST /trainer/student-invites (same caps and errors) and answers 202 { outcome, invite }. '
    + 'An existing account answers the invite in the app (GET /my/trainer/invites). The 201 student profile is kept in the contract but is no longer produced.',
  security: [{ bearerAuth: [] }],
  headers: {
    type: 'object',
    required: ['authorization'],
    properties: {
      authorization: {
        type: 'string',
        description: 'Bearer access token (e.g., "Bearer <token>")',
      },
    },
  },
  body: {
    type: 'object',
    required: ['email'],
    additionalProperties: false,
    properties: {
      email: {
        type: 'string',
        format: 'email',
        description: 'Email of the student to link',
      },
    },
  },
  response: {
    201: {
      ...studentItemSchema,
      description: 'No longer produced: the student is never linked directly (see 202).',
    },
    202: {
      description: 'Invite created and emailed; the link exists only after the student accepts (existing account) or verifies the signup email (new account).',
      type: 'object',
      required: ['outcome', 'invite'],
      properties: {
        outcome: { type: 'string', enum: Object.values(StudentInviteOutcome) },
        invite: studentInviteSchema,
      },
      additionalProperties: false,
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: {
      description: 'Not a trainer, plan student cap reached (platformPlan.studentCapExceeded) or sender email not confirmed after 3 invites in 24h (emailVerification.required)',
      ...errorResponseSchema,
    },
    404: errorResponseSchema,
    409: {
      description: 'Already linked (student.alreadyLinked), already pending (studentInvite.alreadyPending) or trainer profile missing (trainer.profileMissing)',
      ...errorResponseSchema,
    },
    422: {
      description: 'Cannot link self (student.cannotLinkSelf) or student account deactivated (student.accountDeactivated)',
      ...errorResponseSchema,
    },
    429: {
      description: 'Daily invite limit (studentInvite.dailyLimit; details.retryAfterSeconds) or rate limit',
      ...errorResponseSchema,
    },
    500: errorResponseSchema,
  },
};
