import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../src/db.js', () => ({
  prisma: {
    trainer: { findUnique: vi.fn() },
    user: { findUnique: vi.fn(), findFirst: vi.fn() },
    trainerStudent: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
    trainingProtocol: { findMany: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    exerciseTemplate: { findMany: vi.fn(), create: vi.fn() },
    advancedTechnique: { findMany: vi.fn() },
    training: { findMany: vi.fn(), create: vi.fn(), update: vi.fn(), aggregate: vi.fn() },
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
import { ExerciseType, PrescriptionMode, TrainingCategory, WeekDays } from '../../src/constants/training.js'
import { estimateWorkoutDuration } from '../../src/helpers/workout-duration.js'
import { USER_ID, TRAINER_ID, STUDENT_ID } from '../helpers/ai-engine-fixtures.js'

const EXISTING_PROTOCOL_ID = 'protocol-existing'
const SCHEMA_DEFAULT_DURATION = 0
const START_DATE = '2027-01-04'
const EXPIRATION_DATE = '2027-03-01'

const SUPINO = { name: 'Supino reto barra', type: ExerciseType.STRENGTH, prescriptionMode: PrescriptionMode.REPS, sets: 4, repetitions: { min: 8, max: 12 }, restInterval: 90 }
const REMADA = { name: 'Remada curvada', type: ExerciseType.STRENGTH, prescriptionMode: PrescriptionMode.REPS, sets: 3, repetitions: { min: 10, max: 12 }, restInterval: 60 }
const PRANCHA = { name: 'Prancha', type: ExerciseType.MOBILITY, prescriptionMode: PrescriptionMode.DURATION, sets: 3, duration: 45, restInterval: 30 }

const TRAINING_A = { name: 'Treino A', category: TrainingCategory.STRENGTH, weekDay: WeekDays.MONDAY, exercises: [SUPINO, PRANCHA] }
const TRAINING_B = { name: 'Treino B', category: TrainingCategory.STRENGTH, weekDay: WeekDays.WEDNESDAY, exercises: [REMADA] }
const EMPTY_TRAINING = { name: 'Treino C', category: TrainingCategory.STRENGTH, weekDay: WeekDays.FRIDAY, exercises: [] }

let world

// Fresh in-memory rows, seeded with one existing protocol of the trainer.
function emptyWorld() {
  return {
    protocols: [{ id: EXISTING_PROTOCOL_ID, trainerId: TRAINER_ID, assigneeId: STUDENT_ID, deletedAt: null }],
    trainings: [],
    exercises: [],
  }
}

// Stores a training row with the schema default duration unless the write sets one.
function insertTraining(data) {
  const row = { id: `training-${world.trainings.length + 1}`, deletedAt: null, estimatedDurationSeconds: SCHEMA_DEFAULT_DURATION, ...data }
  world.trainings.push(row)
  return { ...row }
}

// Applies an update to a stored training row.
function updateTraining({ where, data }) {
  const row = world.trainings.find((training) => training.id === where.id)
  Object.assign(row, data)
  return { ...row }
}

// Stores an exercise row.
function insertExercise(data) {
  const row = { id: `exercise-${world.exercises.length + 1}`, deletedAt: null, ...data }
  world.exercises.push(row)
  return { ...row }
}

// Live exercises of a training, by order.
function exercisesOf(trainingId) {
  return world.exercises
    .filter((row) => row.trainingId === trainingId && row.deletedAt === null)
    .sort((a, b) => a.order - b.order)
}

// Stores a protocol row.
function insertProtocol(data) {
  const row = { id: `protocol-${world.protocols.length + 1}`, deletedAt: null, ...data }
  world.protocols.push(row)
  return { ...row }
}

// The stored training with the given name.
function storedTraining(name) {
  return world.trainings.find((row) => row.name === name)
}

// What estimateWorkoutDuration gives for the exercises stored under a training.
function expectedDurationOf(name) {
  return estimateWorkoutDuration({ exercises: exercisesOf(storedTraining(name).id) })
}

// Installs the in-memory client behind every Prisma call the two tools may make.
function installWorld() {
  world = emptyWorld()
  prisma.trainer.findUnique.mockResolvedValue({ id: TRAINER_ID })
  prisma.trainerStudent.findUnique.mockResolvedValue({ trainerId: TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true })
  prisma.trainerStudent.findFirst.mockResolvedValue({ trainerId: TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true })
  prisma.trainerStudent.count.mockResolvedValue(1)
  prisma.trainingProtocol.create.mockImplementation(async ({ data }) => insertProtocol(data))
  prisma.trainingProtocol.findUnique.mockImplementation(async ({ where }) => world.protocols.find((row) => row.id === where.id) ?? null)
  prisma.training.create.mockImplementation(async ({ data }) => insertTraining(data))
  prisma.training.update.mockImplementation(async (args) => updateTraining(args))
  prisma.training.aggregate.mockResolvedValue({ _max: { order: null } })
  prisma.exercise.create.mockImplementation(async ({ data }) => insertExercise(data))
  prisma.exercise.findMany.mockImplementation(async ({ where }) => exercisesOf(where.trainingId))
  prisma.exerciseTemplate.findMany.mockResolvedValue([])
  prisma.advancedTechnique.findMany.mockResolvedValue([])
  prisma.$transaction.mockImplementation(async (arg) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)))
}

// Runs create_protocol directly on the student with the given trainings.
function createProtocol(trainings) {
  return executeTool(USER_ID, AI_TOOLS.CREATE_PROTOCOL, {
    assigneeId: STUDENT_ID,
    name: 'Hipertrofia ABC',
    startDate: START_DATE,
    expirationDate: EXPIRATION_DATE,
    trainings,
  })
}

// Runs add_training_to_protocol directly on the existing protocol with the given trainings.
function addTrainings(trainings) {
  return executeTool(USER_ID, AI_TOOLS.ADD_TRAINING_TO_PROTOCOL, { protocolId: EXISTING_PROTOCOL_ID, trainings })
}

beforeEach(() => {
  maybeMarkFirstProtocolCreated.mockResolvedValue(undefined)
  installWorld()
})

describe.each([
  [AI_TOOLS.CREATE_PROTOCOL, createProtocol],
  [AI_TOOLS.ADD_TRAINING_TO_PROTOCOL, addTrainings],
])('%s estimated training duration', (_toolName, runTool) => {
  it('should succeed', async () => {
    const result = await runTool([TRAINING_A, TRAINING_B, EMPTY_TRAINING])

    expect(result.success).toBe(true)
  })

  it.each([TRAINING_A.name, TRAINING_B.name])(
    'should store on %s the duration estimated from its created exercises',
    async (trainingName) => {
      await runTool([TRAINING_A, TRAINING_B, EMPTY_TRAINING])

      const expected = expectedDurationOf(trainingName)
      expect(expected).toBeGreaterThan(SCHEMA_DEFAULT_DURATION)
      expect(storedTraining(trainingName).estimatedDurationSeconds).toBe(expected)
    },
  )

  it('should store a duration estimated from a single training and not the whole protocol', async () => {
    await runTool([TRAINING_A, TRAINING_B])

    const wholeProtocol = estimateWorkoutDuration({ exercises: world.exercises })
    expect(storedTraining(TRAINING_A.name).estimatedDurationSeconds).not.toBe(wholeProtocol)
    expect(storedTraining(TRAINING_A.name).estimatedDurationSeconds).toBe(expectedDurationOf(TRAINING_A.name))
  })

  it('should store a zero duration on a training created without exercises', async () => {
    await runTool([TRAINING_A, EMPTY_TRAINING])

    expect(storedTraining(EMPTY_TRAINING.name).estimatedDurationSeconds).toBe(SCHEMA_DEFAULT_DURATION)
  })

  it('should store a zero duration on a training whose exercises key is missing', async () => {
    const { exercises: _omitted, ...withoutExercises } = EMPTY_TRAINING

    await runTool([withoutExercises])

    expect(storedTraining(EMPTY_TRAINING.name).estimatedDurationSeconds).toBe(SCHEMA_DEFAULT_DURATION)
  })
})
