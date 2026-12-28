import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  inviteCollaborator,
  listCollaborators,
  resendCollaboratorInvite,
} from '../../src/services/collaborator-service.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  COLLABORATOR_INVITE_TTL_MS,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  HOUR_MS,
  MINUTE_MS,
  LONG_AGO,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  COLLABORATOR_EMAIL,
  COLLABORATOR_USER_ID,
  NEW_EMAIL,
  collaborationRow,
  createEmailSender,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { PENDING, ACTIVE, DECLINED, EXPIRED, REVOKED, REMOVED, LEFT } = CollaborationStatus;
const STUDENTS_VIEW = permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.VIEW });
const COLLABORATION = 'trainerCollaboration';
const READ_METHODS = Object.freeze(['findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'findMany']);
const SEAT_READ_METHODS = Object.freeze(['count', 'findMany', 'aggregate', 'groupBy']);
const RAW_METHODS = Object.freeze(['$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe']);
const OWNER_LOCK_SQL = /pg_advisory_xact_lock|for\s+update/i;
const CONFLICT = 409;

// Text and bound values of a raw statement (tagged template, Prisma.sql object or plain string).
function rawStatementText(args) {
  const [first, ...values] = args;
  const strings = Array.isArray(first) ? first : first?.strings;
  const sql = strings ? strings.join('?') : first?.sql ?? String(first);
  return `${sql} ${JSON.stringify([...values, ...(Array.isArray(first?.values) ? first.values : [])])}`;
}

/**
 * Wraps the world's client so every model call and raw statement is logged with the interactive transaction it ran in (null outside one).
 * @param {{ prisma: object }} world
 * @returns {{ prisma: object, log: object[] }}
 */
function recordingPrisma(world) {
  const log = [];
  let transactions = 0;
  const modelProxy = (model, tx) =>
    new Proxy({}, {
      get: (_target, method) => async (args) => {
        log.push({ kind: 'model', tx, model, method, args });
        return world.prisma[model][method](args);
      },
    });
  const clientFor = (tx) =>
    new Proxy({}, {
      get(_target, property) {
        if (property === 'then' || typeof property !== 'string') return undefined;
        if (property === '$transaction') {
          return async (work) => {
            if (typeof work !== 'function') return Promise.all(work);
            transactions += 1;
            return work(clientFor(transactions));
          };
        }
        if (RAW_METHODS.includes(property)) {
          return async (...args) => {
            log.push({ kind: 'raw', tx, method: property, text: rawStatementText(args) });
            return property.startsWith('$query') ? world.prisma.$queryRaw(...args) : 1;
          };
        }
        return modelProxy(property, tx);
      },
    });
  return { prisma: clientFor(null), log };
}

// Whether a where clause counts the owner's seats (live statuses) rather than one email or the invites of the day.
function isSeatQuery(where) {
  const text = JSON.stringify(where ?? {});
  return text.includes(PENDING) && text.includes(ACTIVE) && !text.includes('"email"') && !text.includes('invitedAt');
}

/**
 * Wraps the world's client so that, right after the first read of a collaboration, `change` is applied to it (a concurrent request winning the race).
 * @param {{ prisma: object }} world
 * @param {object} change - data written to the collaboration
 * @returns {object}
 */
function prismaChangingAfterFirstRead(world, change) {
  let changed = false;
  const collaborations = new Proxy(world.prisma[COLLABORATION], {
    get(target, method) {
      if (!READ_METHODS.includes(method)) return target[method];
      return async (args) => {
        const result = await target[method](args);
        if (!changed) {
          changed = true;
          await target.updateMany({ where: {}, data: change });
        }
        return result;
      };
    },
  });
  const client = new Proxy(world.prisma, {
    get(target, property) {
      if (property === COLLABORATION) return collaborations;
      if (property === '$transaction') return async (work) => (typeof work === 'function' ? work(client) : Promise.all(work));
      return target[property];
    },
  });
  return client;
}

describe('collaborator-service review findings (owner side)', () => {
  let emailSender;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    emailSender = createEmailSender();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('listCollaborators keeps expired invites visible (the owner sees "Expirado")', () => {
    it('should list an invite stored as EXPIRED with status EXPIRED', async () => {
      const world = seedCollaboratorWorld({
        collaborations: [collaborationRow({ status: EXPIRED, collaboratorUserId: null, acceptedAt: null })],
      });

      const { items } = await listCollaborators(world.prisma, { ownerUserId: OWNER_USER_ID });

      expect(items).toEqual([expect.objectContaining({ email: COLLABORATOR_EMAIL, status: EXPIRED })]);
    });

    it('should list the stale invite as EXPIRED and the new one as PENDING after re-inviting the same email', async () => {
      const stale = collaborationRow({ status: PENDING, expiresAt: new Date(NOW.getTime() - MINUTE_MS) });
      const world = seedCollaboratorWorld({ collaborations: [stale] });
      const [staleRow] = world.rows(COLLABORATION);
      const created = await inviteCollaborator(
        world.prisma,
        { ownerUserId: OWNER_USER_ID, email: COLLABORATOR_EMAIL, permissions: STUDENTS_VIEW },
        { emailSender },
      );

      const { items } = await listCollaborators(world.prisma, { ownerUserId: OWNER_USER_ID });

      expect(items.map(({ id, status }) => ({ id, status }))).toEqual(
        expect.arrayContaining([
          { id: staleRow.id, status: EXPIRED },
          { id: created.id, status: PENDING },
        ]),
      );
      expect(items).toHaveLength(2);
    });

    it.each([DECLINED, REVOKED, REMOVED, LEFT])('should still leave %s collaborations out of the list', async (status) => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status })] });

      const { items } = await listCollaborators(world.prisma, { ownerUserId: OWNER_USER_ID });

      expect(items).toEqual([]);
    });
  });

  describe('resendCollaboratorInvite when the invite changes between the read and the claim', () => {
    const pendingInvite = () =>
      collaborationRow({
        status: PENDING,
        lastSentAt: LONG_AGO,
        expiresAt: new Date(NOW.getTime() + HOUR_MS),
      });
    const resendRacing = async (change) => {
      const world = seedCollaboratorWorld({ collaborations: [pendingInvite()] });
      const [{ id }] = world.rows(COLLABORATION);
      const prisma = prismaChangingAfterFirstRead(world, change);
      return resendCollaboratorInvite(prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id }, { emailSender });
    };

    it('should answer 409 collaborator.invite.notPending when the invite was accepted meanwhile', async () => {
      const accepted = { status: ACTIVE, collaboratorUserId: COLLABORATOR_USER_ID, acceptedAt: NOW };

      await expect(resendRacing(accepted)).rejects.toMatchObject({
        httpStatus: CONFLICT,
        messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING,
      });
    });

    it('should answer 409 collaborator.invite.notPending when the invite was revoked meanwhile', async () => {
      await expect(resendRacing({ status: REVOKED, endedAt: NOW })).rejects.toMatchObject({
        httpStatus: CONFLICT,
        messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING,
      });
    });

    it('should send no email when the invite stopped being pending meanwhile', async () => {
      await resendRacing({ status: REVOKED, endedAt: NOW }).catch(() => {});

      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
    });

    it('should keep answering 429 collaborator.invite.resendCooldown when a concurrent resend won', async () => {
      await expect(resendRacing({ lastSentAt: NOW, sendCount: 2 })).rejects.toMatchObject({
        httpStatus: 429,
        messageCode: CollaboratorMessageCode.INVITE_RESEND_COOLDOWN,
      });
    });
  });

  describe('inviteCollaborator holds the seat cap under concurrency', () => {
    const inviteRecorded = async () => {
      const world = seedCollaboratorWorld();
      const recorder = recordingPrisma(world);
      await inviteCollaborator(
        recorder.prisma,
        { ownerUserId: OWNER_USER_ID, email: NEW_EMAIL, permissions: STUDENTS_VIEW },
        { emailSender },
      );
      return recorder.log;
    };
    const createIndexOf = (log) => log.findIndex((entry) => entry.model === COLLABORATION && entry.method === 'create');
    const lockIndexIn = (log, tx) => log.findIndex((entry) => entry.kind === 'raw' && entry.tx === tx && OWNER_LOCK_SQL.test(entry.text));

    it('should insert the invite inside an interactive transaction', async () => {
      const log = await inviteRecorded();

      const create = log[createIndexOf(log)];
      expect(create).toBeDefined();
      expect(create.tx).not.toBeNull();
    });

    it('should take an owner-level lock (pg_advisory_xact_lock or SELECT ... FOR UPDATE) in that transaction before the insert', async () => {
      const log = await inviteRecorded();
      const createIndex = createIndexOf(log);
      const tx = log[createIndex]?.tx ?? null;

      const lockIndex = lockIndexIn(log, tx);

      expect(tx).not.toBeNull();
      expect(lockIndex).toBeGreaterThan(-1);
      expect(lockIndex).toBeLessThan(createIndex);
    });

    it("should bind the lock to the owner (the owner's trainer or user id is part of the statement)", async () => {
      const log = await inviteRecorded();
      const tx = log[createIndexOf(log)]?.tx ?? null;

      const lock = log[lockIndexIn(log, tx)];

      expect(lock?.text).toEqual(expect.stringMatching(new RegExp(`${OWNER_TRAINER_ID}|${OWNER_USER_ID}`)));
    });

    it('should count the seats in that transaction after the lock and before the insert', async () => {
      const log = await inviteRecorded();
      const createIndex = createIndexOf(log);
      const tx = log[createIndex]?.tx ?? null;
      const lockIndex = lockIndexIn(log, tx);

      const seatCountIndex = log.findIndex(
        (entry, index) =>
          index > lockIndex &&
          index < createIndex &&
          entry.tx === tx &&
          entry.model === COLLABORATION &&
          SEAT_READ_METHODS.includes(entry.method) &&
          isSeatQuery(entry.args?.where),
      );

      expect(tx).not.toBeNull();
      expect(lockIndex).toBeGreaterThan(-1);
      expect(seatCountIndex).toBeGreaterThan(-1);
    });

    it('should still create the invite with the default expiry through the transaction', async () => {
      const world = seedCollaboratorWorld();
      const recorder = recordingPrisma(world);

      await inviteCollaborator(recorder.prisma, { ownerUserId: OWNER_USER_ID, email: NEW_EMAIL, permissions: STUDENTS_VIEW }, { emailSender });

      expect(world.row(COLLABORATION, { email: NEW_EMAIL })).toMatchObject({
        status: PENDING,
        expiresAt: new Date(NOW.getTime() + COLLABORATOR_INVITE_TTL_MS),
      });
    });
  });
});
