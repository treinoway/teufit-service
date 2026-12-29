import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: {
    trainer: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
  },
}));

import { prisma } from '../../src/db.js';
import { isProfileDataComplete, maybeMarkProfileComplete } from '../../src/services/trainer-onboarding-service.js';
import { projectRow } from '../helpers/prisma-select-projection.js';

const USER_ID = 'trainer-user-1';
const TRAINER_ID = 'trainer-1';
const TRAINER_PHONE = '+5511999998888';
const ALREADY_COMPLETED_AT = new Date('2026-01-01T00:00:00.000Z');

const nameAndAvatar = {
  firstName: 'Ana',
  lastName: 'Silva',
  avatarUrl: 'avatars/user-1.jpg',
};

// Stored trainer row with its user, answered through the select the service asks for
function storedTrainer({ phone = null, profileCompletedAt = null, socials = null } = {}) {
  return {
    id: TRAINER_ID,
    userId: USER_ID,
    profileCompletedAt,
    user: { ...nameAndAvatar, phone, socials },
  };
}

// Makes trainer.findUnique answer the stored trainer the way Prisma would for the requested select
function useStoredTrainer(row) {
  prisma.trainer.findUnique.mockImplementation(async (args) => projectRow(row, args));
  prisma.trainer.updateMany.mockResolvedValue({ count: 1 });
}

describe('trainer-onboarding-service: isProfileDataComplete requires the phone', () => {
  it('should return false when name and avatar are set but phone is null', () => {
    expect(isProfileDataComplete({ user: { ...nameAndAvatar, phone: null } })).toBe(false);
  });

  it('should return false when the phone was not loaded at all', () => {
    expect(isProfileDataComplete({ user: nameAndAvatar })).toBe(false);
  });

  it('should return false when the phone is blank', () => {
    expect(isProfileDataComplete({ user: { ...nameAndAvatar, phone: '  ' } })).toBe(false);
  });

  it('should return true when name, avatar and phone are set', () => {
    expect(isProfileDataComplete({ user: { ...nameAndAvatar, phone: TRAINER_PHONE } })).toBe(true);
  });
});

describe('trainer-onboarding-service: maybeMarkProfileComplete requires the phone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should not mark the profile complete when the trainer has name and avatar but no phone', async () => {
    useStoredTrainer(storedTrainer({ phone: null }));

    await maybeMarkProfileComplete({ userId: USER_ID });

    expect(prisma.trainer.updateMany).not.toHaveBeenCalled();
  });

  it('should mark the profile complete when the trainer has name, avatar and phone', async () => {
    useStoredTrainer(storedTrainer({ phone: TRAINER_PHONE }));

    await maybeMarkProfileComplete({ userId: USER_ID });

    expect(prisma.trainer.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: TRAINER_ID, profileCompletedAt: null },
      data: { profileCompletedAt: expect.any(Date) },
    });
  });

  it('should read the phone on the trainer user lookup', async () => {
    useStoredTrainer(storedTrainer({ phone: TRAINER_PHONE }));

    await maybeMarkProfileComplete({ userId: USER_ID });

    const [{ select }] = prisma.trainer.findUnique.mock.calls[0];
    expect(select.user.select).toMatchObject({ phone: true });
  });

  it('should leave an already completed profile untouched even without a phone', async () => {
    useStoredTrainer(storedTrainer({ phone: null, profileCompletedAt: ALREADY_COMPLETED_AT }));

    await maybeMarkProfileComplete({ userId: USER_ID });

    expect(prisma.trainer.updateMany).not.toHaveBeenCalled();
  });

  it('should leave an already completed profile untouched when the phone is set', async () => {
    useStoredTrainer(storedTrainer({ phone: TRAINER_PHONE, profileCompletedAt: ALREADY_COMPLETED_AT }));

    await maybeMarkProfileComplete({ userId: USER_ID });

    expect(prisma.trainer.updateMany).not.toHaveBeenCalled();
  });

  it('should use the provided transaction client to read the phone and mark the profile', async () => {
    const row = storedTrainer({ phone: TRAINER_PHONE });
    const tx = {
      trainer: {
        findUnique: vi.fn(async (args) => projectRow(row, args)),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };

    await maybeMarkProfileComplete({ userId: USER_ID, tx });

    expect(tx.trainer.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.trainer.findUnique).not.toHaveBeenCalled();
  });
});
