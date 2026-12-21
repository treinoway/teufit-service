import {
  IMPORT_EMAIL_MAX_LENGTH,
  IMPORT_INVITE_IDS_MAX,
  IMPORT_STUDENTS_MAX,
  IMPORT_TEXT_FIELD_MAX_LENGTH,
  importSkipReasonValues,
  importSourceValues,
  importedStudentInviteOutcomeValues,
  importedStudentStatusValues,
} from '../../src/constants/imported-student.js';
import { badRequestErrorResponseSchema, errorResponseSchema } from './error-response.schema.js';

const tags = ['import'];

const optionalText = {
  type: 'string',
  nullable: true,
  description: `Stored trimmed and cut to ${IMPORT_TEXT_FIELD_MAX_LENGTH} characters`,
};

const forbiddenResponse = { description: 'Not a trainer or not an admin (auth.forbidden)', ...errorResponseSchema };
const trainerMissingResponse = { description: 'Trainer profile not found', ...errorResponseSchema };

export const importedStudentSchema = {
  type: 'object',
  required: [
    'id', 'email', 'fullName', 'firstName', 'lastName', 'plan', 'externalStatus', 'expirationDate',
    'source', 'status', 'inviteId', 'inviteError', 'invitedAt', 'createdAt',
  ],
  properties: {
    id: { type: 'string', format: 'uuid' },
    email: { type: 'string' },
    fullName: { type: 'string', nullable: true },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    plan: { type: 'string', nullable: true },
    externalStatus: { type: 'string', nullable: true, description: 'Status as the source system reported it (free text)' },
    expirationDate: { type: 'string', format: 'date', nullable: true, description: 'YYYY-MM-DD' },
    source: { type: 'string', enum: [...importSourceValues] },
    status: { type: 'string', enum: [...importedStudentStatusValues] },
    inviteId: { type: 'string', format: 'uuid', nullable: true, description: 'StudentInvite sent to this student' },
    inviteError: { type: 'string', nullable: true, description: 'messageCode of the last refused invite' },
    invitedAt: { type: 'string', format: 'date-time', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
  },
  additionalProperties: false,
};

const importStudentInputSchema = {
  type: 'object',
  required: ['email'],
  properties: {
    email: {
      type: 'string',
      minLength: 1,
      maxLength: IMPORT_EMAIL_MAX_LENGTH,
      description: 'A value that is not an email address is not saved: it comes back in `skipped` with reason invalid',
    },
    fullName: optionalText,
    firstName: optionalText,
    lastName: optionalText,
    plan: optionalText,
    status: { ...optionalText, description: 'Status in the source system; stored as externalStatus' },
    expirationDate: {
      ...optionalText,
      description: "'dd/mm/yyyy' (as the preview returns it) or 'YYYY-MM-DD'; anything else is stored as null",
    },
  },
  additionalProperties: false,
};

export const importStudentsSchema = {
  tags,
  summary: 'Save students from an import as imported students (admin trainers only)',
  description:
    'Each new email becomes an imported student with status not_invited. No invite and no email are sent. '
    + 'Emails are trimmed and lowercased; a repeated email is imported once. Emails this trainer already has '
    + '(linked student, pending invite, imported student) and values that are not an email address (reason invalid) '
    + `come back in \`skipped\` with the reason. Text fields longer than ${IMPORT_TEXT_FIELD_MAX_LENGTH} characters are cut. `
    + 'Requires the trainer and admin roles.',
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    required: ['source', 'students'],
    properties: {
      source: { type: 'string', enum: [...importSourceValues] },
      students: { type: 'array', minItems: 1, maxItems: IMPORT_STUDENTS_MAX, items: importStudentInputSchema },
    },
    additionalProperties: false,
  },
  response: {
    201: {
      type: 'object',
      required: ['imported', 'skipped'],
      properties: {
        imported: { type: 'array', items: importedStudentSchema },
        skipped: {
          type: 'array',
          items: {
            type: 'object',
            required: ['email', 'reason'],
            properties: {
              email: { type: 'string' },
              reason: { type: 'string', enum: [...importSkipReasonValues] },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: forbiddenResponse,
    404: trainerMissingResponse,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const listImportedStudentsSchema = {
  tags,
  summary: "List the trainer's imported students, newest first (admin trainers only)",
  security: [{ bearerAuth: [] }],
  response: {
    200: {
      type: 'object',
      required: ['items'],
      properties: { items: { type: 'array', items: importedStudentSchema } },
      additionalProperties: false,
    },
    401: errorResponseSchema,
    403: forbiddenResponse,
    404: trainerMissingResponse,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const inviteImportedStudentsSchema = {
  tags,
  summary: 'Send the student invite to imported students (admin trainers only)',
  description:
    'Each id goes through the same flow as POST /trainer/student-invites, one at a time, with the same limits '
    + '(50 invites per 24h, 3 before the sender email is verified, plan student cap). An invited row becomes `invited` with `inviteId`; '
    + 'a refused one becomes `failed` with the refusal messageCode in `inviteError`, and the next id goes on. '
    + 'Ids that are not this trainer\'s imported students fail with resource.notFound. `messageCode` is present only on failures.',
  security: [{ bearerAuth: [] }],
  body: {
    type: 'object',
    required: ['ids'],
    properties: {
      ids: { type: 'array', minItems: 1, maxItems: IMPORT_INVITE_IDS_MAX, items: { type: 'string', format: 'uuid' } },
    },
    additionalProperties: false,
  },
  response: {
    200: {
      type: 'object',
      required: ['results'],
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'outcome'],
            properties: {
              id: { type: 'string' },
              outcome: { type: 'string', enum: [...importedStudentInviteOutcomeValues] },
              messageCode: { type: 'string', description: 'Why the invite was refused (failures only)' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: forbiddenResponse,
    404: trainerMissingResponse,
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const removeImportedStudentSchema = {
  tags,
  summary: 'Remove one of the trainer\'s imported students (admin trainers only)',
  security: [{ bearerAuth: [] }],
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    204: { type: 'null' },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: forbiddenResponse,
    404: { description: 'Not one of the trainer\'s imported students (resource.notFound) or trainer profile not found', ...errorResponseSchema },
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};
