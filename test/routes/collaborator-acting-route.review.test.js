import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));
vi.mock('../../src/services/exercise-template-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  batchDeleteExerciseTemplates: vi.fn(),
}));
vi.mock('../../src/services/challenge-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  previewParticipants: vi.fn(),
}));

import { setupApp } from '../helpers/setup-app.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ChallengeParticipantMode } from '../../src/constants/challenge.js';
import { batchDeleteExerciseTemplates } from '../../src/services/exercise-template-service.js';
import { previewParticipants } from '../../src/services/challenge-service.js';
import {
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  COLLABORATION_HEADER,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  OWNER_USER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { LIBRARY, CHALLENGES } = CollaboratorArea;
const { NONE, VIEW, EDIT } = CollaboratorLevel;
const BATCH_DELETE_URL = '/trainer/exercise-templates/batch-delete';
const PREVIEW_URL = '/trainer/challenges/preview-participants';
const TEMPLATE_IDS = ['77777777-1111-4777-8777-777777777777', '77777777-2222-4777-8777-777777777777'];
const OK = 200;
const FORBIDDEN = 403;

describe('collaborator review findings on real routes (exercise-template-route batch-delete, challenge-route preview-participants)', () => {
  let app;

  const collaboratorAuth = () => ({
    authorization: `Bearer ${app.jwt.sign({ sub: COLLABORATOR_USER_ID, email: COLLABORATOR_EMAIL, roles: [], status: UserStatus.ACTIVE })}`,
  });
  const seed = (permissions) => {
    state.world = seedCollaboratorWorld({ collaboratorIsTrainer: true, collaborations: [collaborationRow({ permissions: permissionsWith(permissions) })] });
  };
  const acting = async (url, payload) => {
    const collaborationId = state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id;
    const res = await app.inject({ method: 'POST', url, payload, headers: { ...collaboratorAuth(), [COLLABORATION_HEADER]: collaborationId } });
    await settle();
    return res;
  };
  const actionRows = () => state.world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.ACTION });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    batchDeleteExerciseTemplates.mockResolvedValue({ deletedCount: TEMPLATE_IDS.length });
    previewParticipants.mockResolvedValue([]);
  });

  afterEach(async () => {
    await settle();
    state.world = null;
    vi.useRealTimers();
  });

  describe('POST /trainer/exercise-templates/batch-delete', () => {
    it('should log the batch delete of a collaborator with library edit as verb delete', async () => {
      seed({ [LIBRARY]: EDIT });

      const res = await acting(BATCH_DELETE_URL, { ids: TEMPLATE_IDS });

      expect(res.statusCode).toBe(OK);
      expect(actionRows()).toEqual([
        expect.objectContaining({ area: LIBRARY, verb: CollaboratorActivityVerb.DELETE, routePattern: BATCH_DELETE_URL, statusCode: OK }),
      ]);
    });

    it('should log a denied batch delete (library view) as verb delete too', async () => {
      seed({ [LIBRARY]: VIEW });

      const res = await acting(BATCH_DELETE_URL, { ids: TEMPLATE_IDS });

      expect(res.statusCode).toBe(FORBIDDEN);
      expect(actionRows()).toEqual([expect.objectContaining({ verb: CollaboratorActivityVerb.DELETE, statusCode: FORBIDDEN })]);
    });
  });

  describe('POST /trainer/challenges/preview-participants (a read sent as POST)', () => {
    const preview = () => acting(PREVIEW_URL, { mode: ChallengeParticipantMode.ALL });

    it('should answer 200 to a collaborator with challenges view, run as the owner', async () => {
      seed({ [CHALLENGES]: VIEW });

      const res = await preview();

      expect(res.statusCode).toBe(OK);
      expect(previewParticipants).toHaveBeenCalledWith(expect.objectContaining({ trainerUserId: OWNER_USER_ID }));
    });

    it('should store no activity row for it', async () => {
      seed({ [CHALLENGES]: VIEW });

      await preview();

      expect(actionRows()).toEqual([]);
    });

    it('should refuse a collaborator without challenges access with 403 permissionDenied requiring view', async () => {
      seed({ [CHALLENGES]: NONE });

      const res = await preview();

      expect(res.statusCode).toBe(FORBIDDEN);
      expect(res.json()).toMatchObject({
        messageCode: CollaboratorMessageCode.PERMISSION_DENIED,
        details: { area: CHALLENGES, required: VIEW },
      });
    });
  });
});
