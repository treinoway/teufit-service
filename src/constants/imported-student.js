export const ImportedStudentStatus = Object.freeze({
  NOT_INVITED: 'not_invited',
  INVITED: 'invited',
  FAILED: 'failed',
});

export const importedStudentStatusValues = Object.freeze(Object.values(ImportedStudentStatus));

export const ImportSource = Object.freeze({
  PRIMECOACHING: 'primecoaching',
});

export const importSourceValues = Object.freeze(Object.values(ImportSource));

// Why an email from an import is already known to the trainer (preview `existing`, import `skipped[].reason`).
export const ExistingStudentReason = Object.freeze({
  LINKED: 'linked',
  INVITED: 'invited',
  IMPORTED: 'imported',
});

export const existingStudentReasonValues = Object.freeze(Object.values(ExistingStudentReason));

// Why a student sent to the import was not saved (`skipped[].reason`): already known, or an email that is not an address.
export const ImportSkipReason = Object.freeze({
  ...ExistingStudentReason,
  INVALID: 'invalid',
});

export const importSkipReasonValues = Object.freeze(Object.values(ImportSkipReason));

export const ImportedStudentInviteOutcome = Object.freeze({
  INVITED: 'invited',
  FAILED: 'failed',
});

export const importedStudentInviteOutcomeValues = Object.freeze(Object.values(ImportedStudentInviteOutcome));

export const ImportErrorCode = Object.freeze({
  FORMAT_CHANGED: 'IMPORT_FORMAT_CHANGED',
});

export const ImportMessageCode = Object.freeze({
  PRIMECOACHING_FORMAT_CHANGED: 'import.primecoaching.formatChanged',
});

export const IMPORT_STUDENTS_MAX = 500;
export const IMPORT_INVITE_IDS_MAX = 100;
export const IMPORT_TEXT_FIELD_MAX_LENGTH = 200;
export const IMPORT_EMAIL_MAX_LENGTH = 320;
// Student rows read from an uploaded sheet; the header row comes on top of these.
export const IMPORT_SHEET_MAX_STUDENT_ROWS = 2000;
