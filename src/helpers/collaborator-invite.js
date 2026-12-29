import crypto from 'node:crypto';
import {
  COLLABORATOR_AI_PREREQUISITES,
  COLLABORATOR_INVITE_TOKEN_BYTES,
  COLLABORATOR_LEVEL_RANK,
  CollaboratorArea,
  CollaboratorLevel,
} from '../constants/collaborator.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HIDDEN_EMAIL_PART = '***';

// Lowercases and trims an email; anything that is not a string becomes ''.
export function normalizeCollaboratorEmail(email) {
  if (typeof email !== 'string') return '';
  return email.trim().toLowerCase();
}

// Generates the raw token of an invite link (URL-safe, never stored).
export function generateCollaboratorInviteToken() {
  return crypto.randomBytes(COLLABORATOR_INVITE_TOKEN_BYTES).toString('base64url');
}

// Hashes the raw token of an invite link into the value stored in TrainerCollaboration.tokenHash.
export function hashCollaboratorInviteToken(token) {
  return crypto.createHash('sha256').update(String(token ?? '')).digest('hex');
}

// Whether a value is a UUID (so it can be used in a uuid column without a database error).
export function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

// Builds the full name of a user, '' when none is set.
export function buildFullName(user) {
  return `${user?.firstName ?? ''} ${user?.lastName ?? ''}`.trim();
}

// Masks an email for a public preview: first letter of the local part and the domain ("b***@example.com").
export function maskEmail(email) {
  const [localPart = '', domain = ''] = String(email ?? '').split('@');
  return `${localPart.charAt(0)}${HIDDEN_EMAIL_PART}@${domain}`;
}

// Fills every area missing from a stored permissions map with `none`, dropping unknown keys.
export function withAllAreas(permissions) {
  const stored = permissions && typeof permissions === 'object' ? permissions : {};
  return Object.fromEntries(
    Object.values(CollaboratorArea).map((area) => [area, stored[area] ?? CollaboratorLevel.NONE]),
  );
}

// Whether a permissions map breaks the iArnold rule: ai on edit while students or library is below edit, or anamneses below view.
export function lacksAiPrerequisites(permissions) {
  if (permissions?.[CollaboratorArea.AI] !== CollaboratorLevel.EDIT) return false;
  return Object.entries(COLLABORATOR_AI_PREREQUISITES).some(
    ([area, minimum]) => (COLLABORATOR_LEVEL_RANK[permissions[area]] ?? 0) < COLLABORATOR_LEVEL_RANK[minimum],
  );
}
