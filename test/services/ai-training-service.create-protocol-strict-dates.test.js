import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/db.js', () => ({
  prisma: {
    trainer: { findUnique: vi.fn() },
    trainerStudent: { findUnique: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
    trainingProtocol: { create: vi.fn() },
    exerciseTemplate: { findMany: vi.fn() },
    advancedTechnique: { findMany: vi.fn() },
    training: { create: vi.fn(), update: vi.fn() },
    exercise: { findMany: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(),
  },
}))

vi.mock('../../src/llm/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getLlmProvider: vi.fn(() => ({ chat: vi.fn(), chatStream: vi.fn(), buildToolResultMessages: vi.fn() })),
}))
vi.mock('../../src/services/platform-plan-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  assertCanUseAi: vi.fn(),
  recordAiAction: vi.fn(),
}))
vi.mock('../../src/services/trainer-onboarding-service.js', () => ({
  maybeMarkFirstProtocolCreated: vi.fn(),
}))
vi.mock('../../src/services/student-dashboard-service.js', () => ({
  buildAiPerformanceSnapshot: vi.fn(),
}))
vi.mock('../../src/services/ai-interaction-log-service.js', () => ({
  writeInteractionLog: vi.fn(),
}))

import { prisma } from '../../src/db.js'
import { executeTool } from '../../src/services/ai-training-service.js'
import { maybeMarkFirstProtocolCreated } from '../../src/services/trainer-onboarding-service.js'
import { AI_TOOLS } from '../../src/constants/ai.js'
import { TrainingCategory } from '../../src/constants/training.js'
import { ValidationAppError } from '../../src/errors/app-error.js'
import { formatDateOnly } from '../../src/helpers/date-helpers.js'
import { USER_ID, TRAINER_ID, STUDENT_ID } from '../helpers/ai-engine-fixtures.js'

const START_DATE = '2027-01-04'
const EXPIRATION_DATE = '2027-03-01'
const LEAP_DAY = '2028-02-29'

const INVALID_DATES = [
  ['a pt-BR day/month/year date', '04/01/2027'],
  ['a day past the end of February', '2027-02-30'],
  ['February 29 of a non-leap year', '2027-02-29'],
  ['a thirteenth month', '2027-13-01'],
  ['unpadded month and day', '2027-1-5'],
  ['a full ISO timestamp', '2027-01-04T00:00:00.000Z'],
  ['an empty string', ''],
]

const BASE_INPUT = {
  assigneeId: STUDENT_ID,
  name: 'Hipertrofia AB',
  startDate: START_DATE,
  expirationDate: EXPIRATION_DATE,
  trainings: [{ name: 'Treino A', category: TrainingCategory.STRENGTH, exercises: [] }],
}

let writes

// Installs the Prisma calls create_protocol makes, counting every protocol and training write.
function installClient() {
  writes = { protocols: [], trainings: [] }
  prisma.trainer.findUnique.mockResolvedValue({ id: TRAINER_ID })
  prisma.trainerStudent.findUnique.mockResolvedValue({ trainerId: TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true })
  prisma.trainerStudent.findFirst.mockResolvedValue({ trainerId: TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true })
  prisma.trainerStudent.count.mockResolvedValue(1)
  prisma.trainingProtocol.create.mockImplementation(async ({ data }) => {
    writes.protocols.push(data)
    return { id: 'protocol-1', deletedAt: null, ...data }
  })
  prisma.training.create.mockImplementation(async ({ data }) => {
    writes.trainings.push(data)
    return { id: `training-${writes.trainings.length}`, deletedAt: null, estimatedDurationSeconds: 0, ...data }
  })
  prisma.training.update.mockImplementation(async ({ where, data }) => ({ id: where.id, ...data }))
  prisma.exercise.findMany.mockResolvedValue([])
  prisma.exerciseTemplate.findMany.mockResolvedValue([])
  prisma.advancedTechnique.findMany.mockResolvedValue([])
  prisma.$transaction.mockImplementation(async (arg) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)))
}

// Runs create_protocol directly with the given input overrides.
function createProtocol(overrides) {
  return executeTool(USER_ID, AI_TOOLS.CREATE_PROTOCOL, { ...BASE_INPUT, ...overrides })
}

beforeEach(() => {
  maybeMarkFirstProtocolCreated.mockResolvedValue(undefined)
  installClient()
})

describe.each(['startDate', 'expirationDate'])('create_protocol %s strict date-only validation', (field) => {
  it.each(INVALID_DATES)('should refuse %s (%j) as a validation error', async (_label, value) => {
    const validation = new ValidationAppError()

    const result = await createProtocol({ [field]: value })

    expect(result).toMatchObject({ success: false, error: validation.error, messageCode: validation.messageCode })
  })

  it.each(INVALID_DATES)('should write nothing for %s (%j)', async (_label, value) => {
    await createProtocol({ [field]: value })

    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(writes.protocols).toHaveLength(0)
    expect(writes.trainings).toHaveLength(0)
  })

  it('should accept a February 29 of a leap year and store that day', async () => {
    const result = await createProtocol({ startDate: LEAP_DAY, expirationDate: LEAP_DAY })

    expect(result.success).toBe(true)
    expect(formatDateOnly(writes.protocols[0][field])).toBe(LEAP_DAY)
  })
})

describe('create_protocol valid YYYY-MM-DD dates', () => {
  it('should succeed', async () => {
    const result = await createProtocol({})

    expect(result.success).toBe(true)
  })

  it('should store the start date as that UTC calendar day', async () => {
    await createProtocol({})

    const stored = writes.protocols[0].startDate
    expect(stored).toBeInstanceOf(Date)
    expect(formatDateOnly(stored)).toBe(START_DATE)
  })

  it('should store the expiration date as that UTC calendar day', async () => {
    await createProtocol({})

    const stored = writes.protocols[0].expirationDate
    expect(stored).toBeInstanceOf(Date)
    expect(formatDateOnly(stored)).toBe(EXPIRATION_DATE)
  })
})
