import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/db.js', () => ({
  prisma: {
    trainer: { findUnique: vi.fn() },
    user: { findUnique: vi.fn(), findFirst: vi.fn() },
    trainerStudent: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
    trainingProtocol: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    trainingProtocolTemplate: { findMany: vi.fn(), create: vi.fn() },
    trainingTemplate: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    exerciseTemplate: { findMany: vi.fn(), create: vi.fn() },
    advancedTechnique: { findMany: vi.fn() },
    training: { findMany: vi.fn(), create: vi.fn(), aggregate: vi.fn() },
    exercise: { findMany: vi.fn(), create: vi.fn() },
    aiConversation: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
    aiMessage: { create: vi.fn() },
    aiTokenUsage: { create: vi.fn() },
    $transaction: vi.fn(),
  },
}))

const mockChat = vi.fn()

vi.mock('../../src/llm/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getLlmProvider: vi.fn(() => ({
    chat: mockChat,
    chatStream: vi.fn(),
    buildToolResultMessages: vi.fn((raw, results) => [
      { role: 'assistant', content: raw },
      { role: 'user', content: results.map((r) => ({ type: 'tool_result', tool_use_id: r.toolCallId, content: r.content })) },
    ]),
  })),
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
import { executeTool, processAiChat } from '../../src/services/ai-training-service.js'
import { normalizeProtocolDateFields } from '../../src/services/training-protocol-service.js'
import { assertCanUseAi, recordAiAction } from '../../src/services/platform-plan-service.js'
import { maybeMarkFirstProtocolCreated } from '../../src/services/trainer-onboarding-service.js'
import { writeInteractionLog } from '../../src/services/ai-interaction-log-service.js'
import { AI_TOOLS } from '../../src/constants/ai.js'
import { ExerciseType, PrescriptionMode, TrainingCategory, TrainingStatus } from '../../src/constants/training.js'
import {
  USER_ID,
  TRAINER_ID,
  STUDENT_ID,
  CONVERSATION_ID,
  PRIOR_EXCHANGE,
  toolResponse,
  stubTrainerContext,
  stubNewConversation,
  stubExistingConversation,
} from '../helpers/ai-engine-fixtures.js'

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const CONFIRMATION = 'Sim, pode fazer'
const START_DATE = '2027-01-04'
const EXPIRATION_DATE = '2027-03-01'
const PROTOCOL_ID = 'protocol-1'
// why: late-evening UTC instants catch any local-timezone formatting that would shift the day.
const START_INSTANT = new Date('2027-01-04T23:30:00.000Z')
const EXPIRATION_INSTANT = new Date('2027-03-01T23:30:00.000Z')
const CREATED_AT = new Date('2026-12-28T10:00:00.000Z')

const ROUTINE_INPUT = {
  assigneeId: STUDENT_ID,
  name: 'Hipertrofia AB',
  startDate: START_DATE,
  expirationDate: EXPIRATION_DATE,
  trainings: [
    {
      name: 'Treino A',
      category: TrainingCategory.STRENGTH,
      exercises: [
        { name: 'Exercicio livre', type: ExerciseType.STRENGTH, prescriptionMode: PrescriptionMode.REPS, sets: 3, repetitions: { min: 10, max: 12 }, restInterval: 60 },
      ],
    },
  ],
}

// Echoes protocol/training/exercise writes as rows (protocol dates stay Date objects, like Prisma returns).
function installWriteEchoes() {
  const activeLink = { trainerId: TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true }
  prisma.user.findUnique.mockImplementation(async ({ where }) => ({ id: where.id, deletedAt: null }))
  prisma.user.findFirst.mockImplementation(async ({ where }) => ({ id: where.id, deletedAt: null }))
  prisma.trainerStudent.findUnique.mockResolvedValue(activeLink)
  prisma.trainerStudent.findFirst.mockResolvedValue(activeLink)
  prisma.trainerStudent.count.mockResolvedValue(1)
  prisma.advancedTechnique.findMany.mockResolvedValue([])
  prisma.trainingProtocol.create.mockImplementation(async ({ data }) => ({ id: PROTOCOL_ID, deletedAt: null, ...data }))
  prisma.training.create.mockImplementation(async ({ data }) => ({ id: `training-${data.order}`, deletedAt: null, ...data }))
  prisma.exercise.create.mockImplementation(async ({ data }) => ({ id: `exercise-${data.order}`, deletedAt: null, ...data }))
  prisma.$transaction.mockImplementation(async (arg) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)))
}

beforeEach(() => {
  assertCanUseAi.mockResolvedValue(undefined)
  recordAiAction.mockResolvedValue(undefined)
  maybeMarkFirstProtocolCreated.mockResolvedValue(undefined)
  writeInteractionLog.mockResolvedValue(undefined)
  prisma.aiTokenUsage.create.mockResolvedValue({})
  stubTrainerContext(prisma)
  stubNewConversation(prisma)
  installWriteEchoes()
})

describe('normalizeProtocolDateFields', () => {
  describe('with Date values', () => {
    it('should format startDate as a YYYY-MM-DD string by its UTC day', () => {
      const result = normalizeProtocolDateFields({ startDate: START_INSTANT, expirationDate: EXPIRATION_INSTANT })

      expect(result.startDate).toBe(START_DATE)
    })

    it('should format expirationDate as a YYYY-MM-DD string by its UTC day', () => {
      const result = normalizeProtocolDateFields({ startDate: START_INSTANT, expirationDate: EXPIRATION_INSTANT })

      expect(result.expirationDate).toBe(EXPIRATION_DATE)
    })

    it('should keep every other field, including DateTime fields, untouched', () => {
      const protocol = { id: PROTOCOL_ID, status: TrainingStatus.ACTIVE, createdAt: CREATED_AT, startDate: START_INSTANT, expirationDate: EXPIRATION_INSTANT }

      const result = normalizeProtocolDateFields(protocol)

      expect(result).toEqual({ id: PROTOCOL_ID, status: TrainingStatus.ACTIVE, createdAt: CREATED_AT, startDate: START_DATE, expirationDate: EXPIRATION_DATE })
    })

    it('should return a new object without mutating the input', () => {
      const protocol = { startDate: START_INSTANT, expirationDate: EXPIRATION_INSTANT }

      const result = normalizeProtocolDateFields(protocol)

      expect(result).not.toBe(protocol)
      expect(protocol.startDate).toBe(START_INSTANT)
      expect(protocol.expirationDate).toBe(EXPIRATION_INSTANT)
    })
  })

  describe('with missing or null values', () => {
    it('should keep a null expirationDate null', () => {
      const result = normalizeProtocolDateFields({ startDate: START_INSTANT, expirationDate: null })

      expect(result.expirationDate).toBeNull()
    })

    it('should not add date keys the protocol does not have', () => {
      const result = normalizeProtocolDateFields({ id: PROTOCOL_ID })

      expect(result).toEqual({ id: PROTOCOL_ID })
      expect(result).not.toHaveProperty('startDate')
      expect(result).not.toHaveProperty('expirationDate')
    })

    it.each([
      ['null', null],
      ['undefined', undefined],
    ])('should return %s input unchanged', (_label, input) => {
      expect(normalizeProtocolDateFields(input)).toBe(input)
    })
  })
})

describe('create_protocol result dates (date-only contract)', () => {
  it('should store Date objects but return startDate as the input YYYY-MM-DD string', async () => {
    const result = await executeTool(USER_ID, AI_TOOLS.CREATE_PROTOCOL, ROUTINE_INPUT)

    expect(prisma.trainingProtocol.create.mock.calls[0][0].data.startDate).toBeInstanceOf(Date)
    expect(result.data.startDate).toBe(START_DATE)
  })

  it('should return expirationDate as the input YYYY-MM-DD string', async () => {
    const result = await executeTool(USER_ID, AI_TOOLS.CREATE_PROTOCOL, ROUTINE_INPUT)

    expect(result.data.expirationDate).toBe(EXPIRATION_DATE)
  })

  it('should return date-only strings in the actions of a confirmed chat turn', async () => {
    stubExistingConversation(prisma, { messages: PRIOR_EXCHANGE })
    mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: ROUTINE_INPUT }))

    const result = await processAiChat(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID })

    const [action] = result.actionsExecuted
    expect(action).toMatchObject({ tool: AI_TOOLS.CREATE_PROTOCOL, success: true })
    expect(action.data.startDate).toBe(START_DATE)
    expect(action.data.expirationDate).toBe(EXPIRATION_DATE)
    expect(action.data.startDate).toMatch(DATE_ONLY_PATTERN)
  })
})
