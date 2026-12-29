import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStudentPanel } from '../../src/services/consistency-student-panel-service.js';
import { getPanelStandings } from '../../src/services/consistency-standings-service.js';
import { getConfig } from '../../src/services/consistency-config-service.js';
import { ensureCurrentSeason } from '../../src/services/consistency-season-service.js';
import { materializeTargets } from '../../src/services/consistency-target-service.js';
import { projectRow } from '../helpers/prisma-select-projection.js';

vi.mock('../../src/services/consistency-standings-service.js', () => ({ getPanelStandings: vi.fn() }));
vi.mock('../../src/services/consistency-config-service.js', () => ({ getConfig: vi.fn() }));
vi.mock('../../src/services/consistency-season-service.js', () => ({ ensureCurrentSeason: vi.fn() }));
vi.mock('../../src/services/consistency-target-service.js', () => ({ materializeTargets: vi.fn() }));

const TRAINER_ID = 'trainer-1';
const STUDENT_ID = 'student-1';
const NOW = new Date('2026-11-11T15:00:00Z');
const STORED_PHONE = '+5511988887777';
const SOCIALS_WHATSAPP = '(11) 91111-2222';

// Stored link of the student to the trainer, with the student's phone and socials
function storedLink({ phone, socials }) {
  return {
    trainerId: TRAINER_ID,
    studentId: STUDENT_ID,
    student: { id: STUDENT_ID, firstName: 'João', lastName: 'Vieira', username: null, phone, socials },
  };
}

// Wires a prisma stand-in whose link lookup answers through the requested select, plus empty panel data
function setup(link) {
  const prisma = {
    trainerStudent: { findFirst: vi.fn(async (args) => projectRow(link, args)) },
    consistencyWeeklyResult: { findMany: vi.fn(async () => []) },
    consistencySeasonStanding: { findMany: vi.fn(async () => []) },
    consistencyContactLog: { findFirst: vi.fn(async () => null) },
    consistencyWeeklyTarget: { findMany: vi.fn(async () => []) },
  };
  getPanelStandings.mockResolvedValue({ season: null, rows: [], entering: [] });
  getConfig.mockResolvedValue({});
  ensureCurrentSeason.mockResolvedValue(null);
  materializeTargets.mockResolvedValue(undefined);
  return prisma;
}

describe('consistency-student-panel-service: whatsapp is the stored phone of the student', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should answer the stored phone even when socials.whatsapp holds another number', async () => {
    const prisma = setup(storedLink({ phone: STORED_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } }));

    const panel = await getStudentPanel(prisma, TRAINER_ID, STUDENT_ID, NOW);

    expect(panel.whatsapp).toBe(STORED_PHONE);
  });

  it('should answer null when only the legacy socials.whatsapp is set (no read-time fallback)', async () => {
    const prisma = setup(storedLink({ phone: null, socials: { whatsapp: SOCIALS_WHATSAPP } }));

    const panel = await getStudentPanel(prisma, TRAINER_ID, STUDENT_ID, NOW);

    expect(panel.whatsapp).toBeNull();
  });

  it('should answer the stored phone when the student has no socials row', async () => {
    const prisma = setup(storedLink({ phone: STORED_PHONE, socials: null }));

    const panel = await getStudentPanel(prisma, TRAINER_ID, STUDENT_ID, NOW);

    expect(panel.whatsapp).toBe(STORED_PHONE);
  });

  it('should answer null when the student has neither phone nor socials', async () => {
    const prisma = setup(storedLink({ phone: null, socials: null }));

    const panel = await getStudentPanel(prisma, TRAINER_ID, STUDENT_ID, NOW);

    expect(panel.whatsapp).toBeNull();
  });

  it('should still answer 404 student.notFound for a student that is not linked', async () => {
    const prisma = setup(null);

    const error = await getStudentPanel(prisma, TRAINER_ID, 'stranger', NOW).catch((caught) => caught);

    expect(error).toMatchObject({ httpStatus: 404, messageCode: 'student.notFound' });
  });
});
