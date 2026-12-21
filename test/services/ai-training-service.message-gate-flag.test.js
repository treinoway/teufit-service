import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/db.js', () => ({
  prisma: {
    trainer: { findUnique: vi.fn() },
    trainerStudent: { findMany: vi.fn(), findUnique: vi.fn() },
    trainingProtocolTemplate: { findMany: vi.fn() },
    trainingTemplate: { findMany: vi.fn() },
    trainingProtocol: { findMany: vi.fn(), findFirst: vi.fn() },
    training: { findFirst: vi.fn() },
    exercise: { findFirst: vi.fn() },
    exerciseTemplate: { findMany: vi.fn() },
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
    buildToolResultMessages: vi.fn(),
  })),
}))

vi.mock('../../src/services/training-protocol-service.js', () => ({
  importFromTemplate: vi.fn(),
  updateProtocol: vi.fn(),
}))
vi.mock('../../src/services/training-service.js', () => ({ updateTraining: vi.fn() }))
vi.mock('../../src/services/exercise-service.js', () => ({ updateExercise: vi.fn() }))
vi.mock('../../src/services/exercise-template-service.js', () => ({
  createExerciseTemplate: vi.fn(),
  updateExerciseTemplate: vi.fn(),
}))
vi.mock('../../src/services/trainer-onboarding-service.js', () => ({
  maybeMarkFirstProtocolCreated: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../src/services/platform-plan-service.js', () => ({
  assertCanUseAi: vi.fn(),
  recordAiAction: vi.fn(),
}))
vi.mock('../../src/services/ai-interaction-log-service.js', () => ({
  writeInteractionLog: vi.fn().mockResolvedValue(undefined),
}))

import { prisma } from '../../src/db.js'
import { processAiChat } from '../../src/services/ai-training-service.js'
import { updateExercise } from '../../src/services/exercise-service.js'
import { assertCanUseAi, recordAiAction } from '../../src/services/platform-plan-service.js'
import { AI_TOOLS } from '../../src/constants/ai.js'
import {
  USER_ID,
  TRAINER_ID,
  STUDENT_ID,
  CONVERSATION_ID,
  textResponse,
  toolResponse,
  stubTrainerContext,
  stubExistingConversation,
} from '../helpers/ai-engine-fixtures.js'

const CONFIRMATION = 'Sim, pode fazer'
const OTHER_STUDENT_ID = 'student-2'
const ENTRY_CALL = Object.freeze({ recordMessage: true })

// Runs a confirmed turn in which the model calls update_exercise on an exercise of the given student.
async function runToolTurnOnStudentOf(assigneeId, extraArgs = {}) {
  prisma.exercise.findFirst.mockResolvedValue({ training: { trainingProtocol: { assigneeId } } })
  mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.UPDATE_EXERCISE, input: { exerciseId: 'ex-1', sets: 5 } }))
  return processAiChat(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID, ...extraArgs })
}

// Lists the calls of assertCanUseAi that ask it to record the trainer's message.
function recordingCalls() {
  return assertCanUseAi.mock.calls.filter(([, , , options]) => options?.recordMessage === true)
}

beforeEach(() => {
  vi.clearAllMocks()
  assertCanUseAi.mockReset()
  assertCanUseAi.mockResolvedValue(undefined)
  recordAiAction.mockResolvedValue(undefined)
  prisma.aiMessage.create.mockResolvedValue({})
  prisma.aiConversation.update.mockResolvedValue({})
  prisma.aiTokenUsage.create.mockResolvedValue({})
  prisma.trainerStudent.findUnique.mockResolvedValue({ studentId: STUDENT_ID })
  updateExercise.mockResolvedValue({ id: 'ex-1', name: 'Supino' })
  stubTrainerContext(prisma)
  stubExistingConversation(prisma)
})

describe('ai-training-service runTurn: which assertCanUseAi call records the trainer message', () => {
  it('should ask the entry gate of a plain chat turn to record the message', async () => {
    mockChat.mockResolvedValue(textResponse('Claro'))

    await processAiChat(USER_ID, { message: 'Oi', conversationId: CONVERSATION_ID })

    expect(assertCanUseAi).toHaveBeenCalledWith(expect.anything(), TRAINER_ID, null, ENTRY_CALL)
  })

  it('should ask the entry gate of a turn about a student to record the message', async () => {
    mockChat.mockResolvedValue(textResponse('Claro'))

    await processAiChat(USER_ID, { message: 'Como vai a Ana?', conversationId: CONVERSATION_ID, studentId: STUDENT_ID })

    expect(assertCanUseAi).toHaveBeenCalledWith(expect.anything(), TRAINER_ID, STUDENT_ID, ENTRY_CALL)
  })

  it('should call the entry gate before the model', async () => {
    mockChat.mockResolvedValue(textResponse('Claro'))

    await processAiChat(USER_ID, { message: 'Oi', conversationId: CONVERSATION_ID })

    expect(assertCanUseAi.mock.invocationCallOrder[0]).toBeLessThan(mockChat.mock.invocationCallOrder[0])
  })

  it('should re-check a write tool aimed at another student without recording a second message', async () => {
    await runToolTurnOnStudentOf(OTHER_STUDENT_ID, { studentId: STUDENT_ID })

    expect(assertCanUseAi).toHaveBeenCalledTimes(2)
    expect(recordingCalls()).toHaveLength(1)
  })

  it('should keep the student of the tool in the re-check that records nothing', async () => {
    await runToolTurnOnStudentOf(OTHER_STUDENT_ID, { studentId: STUDENT_ID })

    const [, , checkedStudentId, options] = assertCanUseAi.mock.calls[1]
    expect(checkedStudentId).toBe(OTHER_STUDENT_ID)
    expect(options?.recordMessage).not.toBe(true)
  })

  it('should record the message on the first call only when a tool turn without a body student re-checks the assignee', async () => {
    await runToolTurnOnStudentOf(STUDENT_ID)

    expect(assertCanUseAi.mock.calls[0]).toEqual([expect.anything(), TRAINER_ID, null, ENTRY_CALL])
    expect(recordingCalls()).toHaveLength(1)
  })
})
