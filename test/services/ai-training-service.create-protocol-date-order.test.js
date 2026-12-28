import { describe, it, expect, vi, beforeEach } from 'vitest'

// Shared list of every ValidationAppError detail raised during a test.
const { validationDetails } = vi.hoisted(() => ({ validationDetails: [] }))

vi.mock('../../src/errors/app-error.js', async (importOriginal) => {
  const original = await importOriginal()
  // why: executeTool drops error details from its result, so the details are recorded at construction.
  class RecordingValidationAppError extends original.ValidationAppError {
    constructor(args) {
      super(args)
      validationDetails.push(...(args?.details ?? []))
    }
  }
  return { ...original, ValidationAppError: RecordingValidationAppError }
})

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
const LATER_EXPIRATION = '2027-03-01'
const EXPIRATION_FIELD = 'expirationDate'

const EXPIRATIONS_BEFORE_START = [
  ['one day before the start', { startDate: START_DATE, expirationDate: '2027-01-03' }],
  ['months before the start', { startDate: START_DATE, expirationDate: '2026-10-15' }],
  ['the last day of the previous year', { startDate: '2027-01-01', expirationDate: '2026-12-31' }],
]

const BASE_INPUT = {
  assigneeId: STUDENT_ID,
  name: 'Hipertrofia AB',
  startDate: START_DATE,
  expirationDate: LATER_EXPIRATION,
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
  validationDetails.length = 0
  maybeMarkFirstProtocolCreated.mockResolvedValue(undefined)
  installClient()
})

describe('validation details recorder', () => {
  it('should capture the expirationDate detail of a malformed expiration date', async () => {
    await createProtocol({ expirationDate: '01/03/2027' })

    expect(validationDetails).toContainEqual(expect.objectContaining({ field: EXPIRATION_FIELD }))
  })
})

describe('create_protocol with an expiration date before the start date (AC 11)', () => {
  it.each(EXPIRATIONS_BEFORE_START)('should refuse %s as a validation error', async (_label, dates) => {
    const validation = new ValidationAppError()

    const result = await createProtocol(dates)

    expect(result).toMatchObject({ success: false, error: validation.error, messageCode: validation.messageCode })
  })

  it.each(EXPIRATIONS_BEFORE_START)('should name expirationDate in the error details for %s', async (_label, dates) => {
    await createProtocol(dates)

    expect(validationDetails).toContainEqual(expect.objectContaining({ field: EXPIRATION_FIELD }))
  })

  it.each(EXPIRATIONS_BEFORE_START)('should open no transaction and write nothing for %s', async (_label, dates) => {
    await createProtocol(dates)

    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(writes.protocols).toHaveLength(0)
    expect(writes.trainings).toHaveLength(0)
  })

  it('should not mark the first protocol as created when refused', async () => {
    await createProtocol(EXPIRATIONS_BEFORE_START[0][1])

    expect(maybeMarkFirstProtocolCreated).not.toHaveBeenCalled()
  })
})

describe('create_protocol with an expiration date on or after the start date (AC 11)', () => {
  it('should accept an expiration equal to the start date and store both days', async () => {
    const result = await createProtocol({ startDate: START_DATE, expirationDate: START_DATE })

    expect(result.success).toBe(true)
    expect(formatDateOnly(writes.protocols[0].startDate)).toBe(START_DATE)
    expect(formatDateOnly(writes.protocols[0].expirationDate)).toBe(START_DATE)
  })

  it('should accept a later expiration and store it', async () => {
    const result = await createProtocol({ startDate: START_DATE, expirationDate: LATER_EXPIRATION })

    expect(result.success).toBe(true)
    expect(formatDateOnly(writes.protocols[0].expirationDate)).toBe(LATER_EXPIRATION)
  })

  it('should raise no expirationDate validation detail for a valid order', async () => {
    await createProtocol({ startDate: START_DATE, expirationDate: START_DATE })

    expect(validationDetails).not.toContainEqual(expect.objectContaining({ field: EXPIRATION_FIELD }))
  })
})
