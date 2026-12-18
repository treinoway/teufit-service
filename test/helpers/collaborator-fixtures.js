import { vi } from 'vitest';
import { createCollaboratorWorld } from './collaborator-world.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  COLLABORATOR_INVITE_TTL_MS,
} from '../../src/constants/collaborator.js';

export const MINUTE_MS = 60 * 1000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

// Noon in America/Sao_Paulo, far from both the UTC and the São Paulo midnight.
export const NOW = new Date('2026-12-09T15:00:00.000Z');
export const LONG_AGO = new Date('2026-10-01T12:00:00.000Z');
export const VERIFIED_AT = new Date('2026-09-01T12:00:00.000Z');

export const OWNER_USER_ID = '11111111-1111-4111-8111-111111111111';
export const OWNER_TRAINER_ID = '11111111-2222-4111-8111-111111111111';
export const OWNER_EMAIL = 'ana.coach@example.com';
export const OWNER_NAME = 'Ana Coach';

export const COLLABORATOR_USER_ID = '22222222-1111-4222-8222-222222222222';
export const COLLABORATOR_TRAINER_ID = '22222222-2222-4222-8222-222222222222';
export const COLLABORATOR_EMAIL = 'beatriz@example.com';

export const OTHER_OWNER_USER_ID = '33333333-1111-4333-8333-333333333333';
export const OTHER_OWNER_TRAINER_ID = '33333333-2222-4333-8333-333333333333';
export const OTHER_OWNER_EMAIL = 'carlos@example.com';

export const STRANGER_USER_ID = '44444444-1111-4444-8444-444444444444';
export const STRANGER_EMAIL = 'diego@example.com';

export const STUDENT_ID = '55555555-1111-4555-8555-555555555555';
export const STUDENT_NAME = 'Maria Souza';

export const NEW_EMAIL = 'nova.colega@example.com';
export const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';

export const ALL_AREAS = Object.freeze(Object.values(CollaboratorArea));

const { DIAMOND } = PLATFORM_PLAN_TIERS;
const INVITE_LINK = /\/colaborar\?token=([^"&\s\\]+)/;

/**
 * Builds a full permissions map: every area `none`, then the given overrides.
 * @param {object} [overrides] - area -> level
 * @returns {object}
 */
export function permissionsWith(overrides = {}) {
  return { ...Object.fromEntries(ALL_AREAS.map((area) => [area, CollaboratorLevel.NONE])), ...overrides };
}

// Permissions map granting edit on every area (the ai area only knows none/edit).
export function allEditPermissions() {
  return Object.fromEntries(ALL_AREAS.map((area) => [area, CollaboratorLevel.EDIT]));
}

/**
 * Builds a TrainerCollaboration row of the owner for the collaborator (ACTIVE with students view by default).
 * @param {object} [overrides]
 * @returns {object}
 */
export function collaborationRow(overrides = {}) {
  const status = overrides.status ?? CollaborationStatus.ACTIVE;
  const isActiveLike = status !== CollaborationStatus.PENDING;
  return {
    ownerTrainerId: OWNER_TRAINER_ID,
    collaboratorUserId: isActiveLike ? COLLABORATOR_USER_ID : null,
    email: COLLABORATOR_EMAIL,
    status,
    permissions: permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.VIEW }),
    sendCount: 1,
    invitedAt: LONG_AGO,
    lastSentAt: LONG_AGO,
    expiresAt: new Date(LONG_AGO.getTime() + COLLABORATOR_INVITE_TTL_MS),
    acceptedAt: isActiveLike ? LONG_AGO : null,
    lastActiveAt: null,
    ...overrides,
  };
}

// Builds a user row with a trainer role and a name.
function trainerUser(id, email, firstName, lastName) {
  return { id, email, firstName, lastName, roles: [Roles.TRAINER], status: UserStatus.ACTIVE, createdAt: LONG_AGO };
}

/**
 * Seeds the world of one owner (trainer on `ownerTier`), one collaborator account, another owner and a student.
 * @param {object} [options]
 * @param {string|null} [options.ownerTier] - null leaves the owner without a subscription (FREE)
 * @param {string} [options.ownerStatus]
 * @param {boolean} [options.collaboratorIsTrainer] - gives the collaborator a Trainer row of their own (FREE)
 * @param {boolean} [options.collaboratorVerified]
 * @param {boolean} [options.collaboratorExists]
 * @param {object[]} [options.collaborations]
 * @param {object} [options.extra] - more rows per model, appended to the seeded ones
 * @param {string[]} [options.failingWrites]
 */
export function seedCollaboratorWorld({
  ownerTier = DIAMOND,
  ownerStatus = PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
  collaboratorIsTrainer = false,
  collaboratorVerified = true,
  collaboratorExists = true,
  collaborations = [],
  extra = {},
  failingWrites = [],
} = {}) {
  const users = [
    trainerUser(OWNER_USER_ID, OWNER_EMAIL, 'Ana', 'Coach'),
    trainerUser(OTHER_OWNER_USER_ID, OTHER_OWNER_EMAIL, 'Carlos', 'Dias'),
    { id: STRANGER_USER_ID, email: STRANGER_EMAIL, firstName: 'Diego', lastName: 'Reis', roles: [], status: UserStatus.ACTIVE, createdAt: LONG_AGO },
    { id: STUDENT_ID, email: 'maria@example.com', firstName: 'Maria', lastName: 'Souza', roles: [], status: UserStatus.ACTIVE, createdAt: LONG_AGO },
  ];
  if (collaboratorExists) {
    users.push({
      id: COLLABORATOR_USER_ID,
      email: COLLABORATOR_EMAIL,
      firstName: 'Beatriz',
      lastName: 'Lima',
      roles: collaboratorIsTrainer ? [Roles.TRAINER] : [],
      status: UserStatus.ACTIVE,
      createdAt: LONG_AGO,
    });
  }
  const accounts = [
    { userId: OWNER_USER_ID, provider: 'email', verifiedAt: VERIFIED_AT },
    { userId: OTHER_OWNER_USER_ID, provider: 'email', verifiedAt: VERIFIED_AT },
    { userId: STRANGER_USER_ID, provider: 'email', verifiedAt: VERIFIED_AT },
  ];
  if (collaboratorExists) {
    accounts.push({ userId: COLLABORATOR_USER_ID, provider: 'email', verifiedAt: collaboratorVerified ? VERIFIED_AT : null });
  }
  const trainers = [
    { id: OWNER_TRAINER_ID, userId: OWNER_USER_ID },
    { id: OTHER_OWNER_TRAINER_ID, userId: OTHER_OWNER_USER_ID },
  ];
  if (collaboratorExists && collaboratorIsTrainer) trainers.push({ id: COLLABORATOR_TRAINER_ID, userId: COLLABORATOR_USER_ID });
  const subscriptions = [{ trainerId: OTHER_OWNER_TRAINER_ID, tier: DIAMOND, status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE }];
  if (ownerTier) subscriptions.push({ trainerId: OWNER_TRAINER_ID, tier: ownerTier, status: ownerStatus });

  const seed = { user: users, account: accounts, trainer: trainers, platformSubscription: subscriptions, trainerCollaboration: collaborations };
  for (const [model, rows] of Object.entries(extra)) seed[model] = [...(seed[model] ?? []), ...rows];
  return createCollaboratorWorld(seed, { failingWrites });
}

// Builds an email sender double whose collaborator invite email succeeds.
export function createEmailSender() {
  return { sendCollaboratorInviteEmail: vi.fn().mockResolvedValue({ data: { id: 'email-id' } }) };
}

/**
 * Extracts the raw invite token from the link (/colaborar?token=...) of the n-th collaborator invite email sent.
 * @param {import('vitest').Mock} sendMock
 * @param {number} [callIndex] - defaults to the last call
 * @returns {string|null}
 */
export function inviteTokenFrom(sendMock, callIndex = sendMock.mock.calls.length - 1) {
  const args = sendMock.mock.calls[callIndex];
  if (!args) return null;
  const match = INVITE_LINK.exec(JSON.stringify(args));
  return match ? decodeURIComponent(match[1]) : null;
}

// Waits for fire-and-forget work (onResponse hooks, background writes) to reach the in-memory database.
export async function settle() {
  for (let round = 0; round < 5; round += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}
