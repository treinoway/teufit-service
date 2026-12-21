import { IMPORT_SHEET_MAX_STUDENT_ROWS, existingStudentReasonValues } from '../../src/constants/imported-student.js';
import { badRequestErrorResponseSchema, errorResponseSchema } from './error-response.schema.js';

const previewStudentSchema = {
  type: 'object',
  properties: {
    fullName: { type: 'string', nullable: true },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    email: { type: 'string', nullable: true },
    plan: { type: 'string', nullable: true },
    status: { type: 'string', nullable: true, description: 'Status as PrimeCoaching reports it (free text)' },
    expirationDate: { type: 'string', nullable: true, description: 'dd/mm/yyyy for date cells; a text cell as written in the export' },
    daysRemaining: { type: 'number', nullable: true },
    anamnesis: { type: 'string', nullable: true },
    photos: { type: 'string', nullable: true },
    training: { type: 'string', nullable: true },
    diet: { type: 'string', nullable: true },
    cardio: { type: 'string', nullable: true },
    duplicateEmail: { type: 'boolean', description: 'The email appears more than once in the file' },
    existing: {
      type: 'string',
      nullable: true,
      enum: [...existingStudentReasonValues, null],
      description: 'Already known to this trainer: linked student, pending invite or imported student; null when new',
    },
  },
  additionalProperties: false,
};

const importSummarySchema = {
  type: 'object',
  required: ['total', 'withEmail', 'withoutEmail', 'duplicateEmails'],
  properties: {
    total: { type: 'integer', description: 'Total rows in the export' },
    withEmail: { type: 'integer', description: 'Rows with an email (returned as students)' },
    withoutEmail: { type: 'integer', description: 'Rows without an email (left out of the student list)' },
    duplicateEmails: { type: 'integer', description: 'Distinct emails that appear more than once' },
    truncated: {
      type: 'boolean',
      description: `Present (true) only when the sheet has more than ${IMPORT_SHEET_MAX_STUDENT_ROWS} rows: only the first ones were read`,
    },
  },
  additionalProperties: false,
};

export const importPrimeCoachingPreviewSchema = {
  tags: ['import'],
  summary: 'Preview student import from PrimeCoaching (admin trainers only)',
  description:
    'Accepts a PrimeCoaching active-customers .xlsx export as multipart/form-data (field `file`, max 5 MB), parses it and returns the students '
    + `with an email plus a summary. At most ${IMPORT_SHEET_MAX_STUDENT_ROWS} rows are read (summary.truncated when there are more). `
    + 'Each student says in `existing` whether this trainer already has it. Nothing is saved. '
    + 'Requires the trainer and admin roles.',
  consumes: ['multipart/form-data'],
  security: [{ bearerAuth: [] }],
  response: {
    200: {
      type: 'object',
      required: ['students', 'summary'],
      properties: {
        students: { type: 'array', items: previewStudentSchema },
        summary: importSummarySchema,
      },
      additionalProperties: false,
    },
    400: {
      description: 'No file / not multipart (validation.failed) or an unreadable file / not a PrimeCoaching export (import.primecoaching.formatChanged)',
      ...badRequestErrorResponseSchema,
    },
    401: errorResponseSchema,
    403: { description: 'Not a trainer or not an admin (auth.forbidden)', ...errorResponseSchema },
    404: { description: 'Trainer profile not found', ...errorResponseSchema },
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};
