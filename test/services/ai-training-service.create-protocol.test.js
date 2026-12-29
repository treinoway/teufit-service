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
const mockChatStream = vi.fn()

vi.mock('../../src/llm/index.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getLlmProvider: vi.fn(() => ({
    chat: mockChat,
    chatStream: mockChatStream,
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
import { executeTool, processAiChat, processAiChatStream } from '../../src/services/ai-training-service.js'
import { TOOLS } from '../../src/services/ai-tool-definitions.js'
import { assertCanUseAi, recordAiAction } from '../../src/services/platform-plan-service.js'
import { maybeMarkFirstProtocolCreated } from '../../src/services/trainer-onboarding-service.js'
import { writeInteractionLog } from '../../src/services/ai-interaction-log-service.js'
import { AI_TOOLS } from '../../src/constants/ai.js'
import { PLATFORM_PLAN_ERRORS } from '../../src/constants/platform-plan.js'
import { SubscriptionMessageCode } from '../../src/constants/subscription.js'
import {
  ExerciseType,
  PrescriptionMode,
  TrainingCategory,
  TrainingLevel,
  TrainingStatus,
  WeekDays,
} from '../../src/constants/training.js'
import { ValidationAppError } from '../../src/errors/app-error.js'
import { formatDateOnly } from '../../src/helpers/date-helpers.js'
import ptBR from '../../src/i18n/locales/pt-BR.js'
import enUS from '../../src/i18n/locales/en-US.js'
import {
  USER_ID,
  TRAINER_ID,
  STUDENT_ID,
  CONVERSATION_ID,
  PRIOR_EXCHANGE,
  toolResponse,
  streamOf,
  drain,
  stubTrainerContext,
  stubNewConversation,
  stubExistingConversation,
} from '../helpers/ai-engine-fixtures.js'

const TOOL_NAME = 'create_protocol'
const OTHER_TRAINER_ID = 'trainer-2'
const OTHER_TRAINERS_STUDENT_ID = 'student-of-trainer-2'
const BLOCKED_STUDENT_ID = 'student-blocked'
const ADMIN_TRAINER_ID = 'admin-trainer'
const CONFIRMATION = 'Sim, pode fazer'
const START_DATE = '2027-01-04'
const EXPIRATION_DATE = '2027-03-01'
const ROUTINE_NAME = 'Hipertrofia AB'
const DROP_SET_ID = 'tech-drop-set'
const FOREIGN_TECHNIQUE_ID = 'tech-other-trainer-private'
const UNKNOWN_TOOL_ERROR = 'UNKNOWN_TOOL'
const FAILED_ACTION_PREFIX = 'Não foi possível executar a ação'
const MISSING_EXERCISES_WARNING = 'não foram incluídos'
const STUDENT_ROUTINE_LABEL_PT = 'Criando rotina do aluno'

const STUDENT_LINKS = [
  { trainerId: TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true },
  { trainerId: TRAINER_ID, studentId: BLOCKED_STUDENT_ID, activeOnPlan: false },
  { trainerId: OTHER_TRAINER_ID, studentId: OTHER_TRAINERS_STUDENT_ID, activeOnPlan: true },
]

const PUBLIC_SUPINO = {
  id: 'lib-supino',
  trainerId: ADMIN_TRAINER_ID,
  name: 'Supino Reto com Barra',
  type: ExerciseType.STRENGTH,
  videoUrl: 'https://videos.example.com/supino.mp4',
  gifUrl: 'https://gifs.example.com/supino.gif',
  videoFileKey: null,
  isPublic: true,
  advancedTechniqueLinks: [],
}

const OWN_REMADA = {
  id: 'lib-remada',
  trainerId: TRAINER_ID,
  name: 'Remada Curvada',
  type: ExerciseType.STRENGTH,
  videoUrl: null,
  gifUrl: 'https://gifs.example.com/remada.gif',
  videoFileKey: null,
  isPublic: false,
  advancedTechniqueLinks: [
    { advancedTechniqueId: FOREIGN_TECHNIQUE_ID, order: 0 },
    { advancedTechniqueId: DROP_SET_ID, order: 1 },
  ],
}

const SUPINO = { name: 'supino reto barra', type: ExerciseType.STRENGTH, prescriptionMode: PrescriptionMode.REPS, sets: 4, repetitions: { min: 8, max: 12 }, restInterval: 90 }
const REMADA = { name: 'remada curvada', type: ExerciseType.STRENGTH, prescriptionMode: PrescriptionMode.REPS, sets: 3, repetitions: { min: 10, max: 12 }, restInterval: 60 }
const UNKNOWN = { name: 'Exercicio inventado', type: ExerciseType.STRENGTH, prescriptionMode: PrescriptionMode.REPS, sets: 3, repetitions: { min: 12, max: 15 }, restInterval: 45 }

const ROUTINE_INPUT = {
  assigneeId: STUDENT_ID,
  name: ROUTINE_NAME,
  startDate: START_DATE,
  expirationDate: EXPIRATION_DATE,
  trainingLevel: TrainingLevel.INTERMEDIATE,
  trainings: [
    { name: 'Treino A', category: TrainingCategory.STRENGTH, weekDay: WeekDays.MONDAY, exercises: [SUPINO, UNKNOWN] },
    { name: 'Treino B', category: TrainingCategory.STRENGTH, weekDay: WeekDays.WEDNESDAY, exercises: [REMADA] },
  ],
}

const LISTED_ROUTINE_PROPOSAL = [
  { role: 'user', content: 'Monta uma rotina AB de hipertrofia pra Ana' },
  { role: 'assistant', content: 'Vou criar a rotina Hipertrofia AB para a Ana:\n- Treino A: Supino reto 4x8-12\n- Treino B: Remada curvada 3x10-12\nConfirma?' },
]

const PROPOSAL_WITHOUT_QUESTION = [
  { role: 'user', content: 'Quais alunos eu tenho?' },
  { role: 'assistant', content: 'Você tem a Ana e o João.' },
]

let world

// Fresh in-memory rows of protocols, trainings and exercises written by the tool.
function emptyWorld() {
  return { protocols: [], trainings: [], exercises: [], writesOutsideTransaction: 0, inTransaction: false }
}

// Counts a write made outside any transaction.
function recordWrite() {
  if (!world.inTransaction) world.writesOutsideTransaction += 1
}

// Copies a row without the given relation keys.
function withoutKeys(row, keys) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)))
}

// Lists the rows of a nested `create` (single object or array).
function nestedCreates(relation) {
  if (!relation?.create) return []
  return Array.isArray(relation.create) ? relation.create : [relation.create]
}

// Stores an exercise row.
function insertExercise(data) {
  recordWrite()
  const row = { id: `exercise-${world.exercises.length + 1}`, deletedAt: null, ...data }
  world.exercises.push(row)
  return row
}

// Stores a training row and its nested exercises.
function insertTraining(data) {
  recordWrite()
  const row = { id: `training-${world.trainings.length + 1}`, deletedAt: null, ...withoutKeys(data, ['exercises']) }
  world.trainings.push(row)
  nestedCreates(data.exercises).forEach((exercise) => insertExercise({ ...exercise, trainingId: row.id }))
  return row
}

// Stores a protocol row and its nested trainings.
function insertProtocol(data) {
  recordWrite()
  const row = { id: `protocol-${world.protocols.length + 1}`, deletedAt: null, ...withoutKeys(data, ['trainings']) }
  world.protocols.push(row)
  nestedCreates(data.trainings).forEach((training) => insertTraining({ ...training, trainingProtocolId: row.id }))
  return row
}

// Exercises of a training, by order.
function exercisesOf(trainingId) {
  return world.exercises.filter((row) => row.trainingId === trainingId).sort((a, b) => a.order - b.order)
}

// Trainings of a protocol with their exercises, by order.
function trainingsOf(protocolId) {
  return world.trainings
    .filter((row) => row.trainingProtocolId === protocolId)
    .sort((a, b) => a.order - b.order)
    .map((row) => ({ ...row, exercises: exercisesOf(row.id) }))
}

// A stored protocol with its trainings and their exercises, or null.
function composeProtocol(protocolId) {
  const row = world.protocols.find((protocol) => protocol.id === protocolId)
  return row ? { ...row, trainings: trainingsOf(row.id) } : null
}

// Finds the trainer-student link a where clause points at (compound key or flat fields).
function findLink(where = {}) {
  const key = where.trainerId_studentId ?? where
  const link = STUDENT_LINKS.find((row) =>
    row.trainerId === key.trainerId &&
    row.studentId === key.studentId &&
    (where.activeOnPlan === undefined || row.activeOnPlan === where.activeOnPlan),
  )
  return link ? { ...link } : null
}

// Runs an interactive transaction on the fake client, rolling the rows back when it throws.
async function runTransaction(arg) {
  if (typeof arg !== 'function') return Promise.all(arg)
  const snapshot = { protocols: [...world.protocols], trainings: [...world.trainings], exercises: [...world.exercises] }
  world.inTransaction = true
  try {
    return await arg(prisma)
  } catch (err) {
    Object.assign(world, snapshot)
    throw err
  } finally {
    world.inTransaction = false
  }
}

// Answers the exercise library lookup with the public and own templates, and nothing else.
function exerciseTemplatesFor({ where } = {}) {
  return where?.OR ? [PUBLIC_SUPINO, OWN_REMADA] : []
}

// Answers the technique visibility check: only the drop set is visible to the trainer.
function visibleTechniques({ where } = {}) {
  return (where?.id?.in ?? []).filter((id) => id === DROP_SET_ID).map((id) => ({ id }))
}

// Echoes a template write so a wrongly created template does not crash the tool.
function echoTemplate({ data }) {
  return { id: `template-${data.name}`, ...data }
}

// Installs the in-memory client behind every Prisma call create_protocol may make.
function installWorld() {
  world = emptyWorld()
  prisma.trainer.findUnique.mockResolvedValue({ id: TRAINER_ID })
  prisma.user.findUnique.mockImplementation(async ({ where }) => ({ id: where.id, deletedAt: null }))
  prisma.user.findFirst.mockImplementation(async ({ where }) => ({ id: where.id, deletedAt: null }))
  prisma.trainerStudent.findUnique.mockImplementation(async ({ where }) => findLink(where))
  prisma.trainerStudent.findFirst.mockImplementation(async ({ where }) => findLink(where))
  prisma.trainerStudent.count.mockImplementation(async ({ where }) => (findLink(where) ? 1 : 0))
  prisma.trainingProtocol.create.mockImplementation(async ({ data, include }) => {
    const row = insertProtocol(data)
    return include ? composeProtocol(row.id) : { ...row }
  })
  prisma.trainingProtocol.findUnique.mockImplementation(async ({ where }) => composeProtocol(where.id))
  prisma.trainingProtocol.findFirst.mockImplementation(async ({ where }) => composeProtocol(where.id))
  prisma.training.create.mockImplementation(async ({ data }) => ({ ...insertTraining(data) }))
  prisma.training.aggregate.mockImplementation(async ({ where }) => {
    const orders = trainingsOf(where.trainingProtocolId).map((row) => row.order)
    return { _max: { order: orders.length > 0 ? Math.max(...orders) : null } }
  })
  prisma.training.findMany.mockImplementation(async ({ where }) => trainingsOf(where.trainingProtocolId))
  prisma.exercise.create.mockImplementation(async ({ data }) => ({ ...insertExercise(data) }))
  prisma.exercise.findMany.mockImplementation(async ({ where }) => exercisesOf(where.trainingId))
  prisma.exerciseTemplate.findMany.mockImplementation(async (args) => exerciseTemplatesFor(args))
  prisma.exerciseTemplate.create.mockImplementation(async (args) => echoTemplate(args))
  prisma.trainingTemplate.create.mockImplementation(async (args) => echoTemplate(args))
  prisma.trainingProtocolTemplate.create.mockImplementation(async (args) => echoTemplate(args))
  prisma.advancedTechnique.findMany.mockImplementation(async (args) => visibleTechniques(args))
  prisma.$transaction.mockImplementation(runTransaction)
}

// Runs create_protocol directly with the given input overrides.
function createProtocol(overrides = {}) {
  return executeTool(USER_ID, AI_TOOLS.CREATE_PROTOCOL, { ...ROUTINE_INPUT, ...overrides })
}

// The single protocol the tool stored.
function storedProtocol() {
  return world.protocols[0]
}

// Stored exercises of the stored training with the given name.
function storedExercisesOf(trainingName) {
  const training = world.trainings.find((row) => row.name === trainingName)
  return training ? exercisesOf(training.id) : []
}

// Whether the tool left no protocol, training or exercise behind.
function nothingWritten() {
  return world.protocols.length === 0 && world.trainings.length === 0 && world.exercises.length === 0
}

// Schema projection without free-text descriptions, to compare shapes.
function schemaShape(schema) {
  if (Array.isArray(schema)) return schema.map(schemaShape)
  if (schema === null || typeof schema !== 'object') return schema
  return Object.fromEntries(
    Object.entries(schema).filter(([key]) => key !== 'description').map(([key, value]) => [key, schemaShape(value)]),
  )
}

// The tool definition offered to the model under a name.
function toolDefinition(name) {
  return TOOLS.find((tool) => tool.name === name)
}

// Status messages streamed while a confirmed create_protocol turn runs.
async function streamedStatuses(language) {
  stubExistingConversation(prisma, { messages: PRIOR_EXCHANGE })
  mockChatStream.mockImplementation(streamOf(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: ROUTINE_INPUT })))
  const events = await drain(processAiChatStream(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID }, { language }))
  return events.filter((event) => event.event === 'status').map((event) => event.data.message)
}

beforeEach(() => {
  assertCanUseAi.mockResolvedValue(undefined)
  recordAiAction.mockResolvedValue(undefined)
  maybeMarkFirstProtocolCreated.mockResolvedValue(undefined)
  writeInteractionLog.mockResolvedValue(undefined)
  prisma.aiTokenUsage.create.mockResolvedValue({})
  stubTrainerContext(prisma)
  stubNewConversation(prisma)
  installWorld()
})

describe('create_protocol tool name (AC 1)', () => {
  it('should expose the create_protocol constant', () => {
    expect(AI_TOOLS.CREATE_PROTOCOL).toBe(TOOL_NAME)
  })
})

describe('create_protocol tool definition in ai-tool-definitions (AC 1)', () => {
  it('should be offered to the model', () => {
    expect(toolDefinition(TOOL_NAME)).toBeDefined()
  })

  it('should require the student, name, dates and trainings', () => {
    const { required } = toolDefinition(TOOL_NAME).input_schema

    expect([...required].sort()).toEqual(['assigneeId', 'expirationDate', 'name', 'startDate', 'trainings'])
  })

  it('should require at least one training', () => {
    const { trainings } = toolDefinition(TOOL_NAME).input_schema.properties

    expect(trainings).toMatchObject({ type: 'array', minItems: 1 })
  })

  it('should describe each training exactly like add_training_to_protocol does', () => {
    const own = toolDefinition(TOOL_NAME).input_schema.properties.trainings.items
    const reference = toolDefinition(AI_TOOLS.ADD_TRAINING_TO_PROTOCOL).input_schema.properties.trainings.items

    expect(schemaShape(own)).toEqual(schemaShape(reference))
  })

  it.each(['description', 'trainingLevel', 'type', 'genderOrdination'])('should accept the optional protocol field %s', (field) => {
    const { properties, required } = toolDefinition(TOOL_NAME).input_schema

    expect(properties).toHaveProperty(field)
    expect(required).not.toContain(field)
  })
})

describe('create_protocol creates the routine straight on the student (AC 1)', () => {
  it('should succeed', async () => {
    const result = await createProtocol()

    expect(result.success).toBe(true)
  })

  it('should create one active protocol for the student, with no template behind it', async () => {
    await createProtocol()

    expect(world.protocols).toHaveLength(1)
    expect(storedProtocol()).toMatchObject({
      trainerId: TRAINER_ID,
      assigneeId: STUDENT_ID,
      protocolTemplateId: null,
      status: TrainingStatus.ACTIVE,
      name: ROUTINE_NAME,
    })
  })

  it('should store the start and expiration dates as date-only values', async () => {
    await createProtocol()

    expect(storedProtocol().startDate).toBeInstanceOf(Date)
    expect(formatDateOnly(storedProtocol().startDate)).toBe(START_DATE)
    expect(formatDateOnly(storedProtocol().expirationDate)).toBe(EXPIRATION_DATE)
  })

  it('should store the optional protocol fields the model sent', async () => {
    await createProtocol()

    expect(storedProtocol().trainingLevel).toBe(TrainingLevel.INTERMEDIATE)
  })

  it('should accept a [ASSIGNEE_REF:...] wrapped student id', async () => {
    await createProtocol({ assigneeId: `[ASSIGNEE_REF:${STUDENT_ID}]` })

    expect(storedProtocol().assigneeId).toBe(STUDENT_ID)
  })

  it('should create the trainings in the given order inside the new protocol', async () => {
    await createProtocol()

    const trainings = trainingsOf(storedProtocol().id)
    expect(trainings.map((row) => row.name)).toEqual(['Treino A', 'Treino B'])
    expect(trainings.map((row) => row.order)).toEqual([0, 1])
  })

  it('should keep category and weekday of each training', async () => {
    await createProtocol()

    expect(trainingsOf(storedProtocol().id)[1]).toMatchObject({ category: TrainingCategory.STRENGTH, weekDay: WeekDays.WEDNESDAY })
  })

  it('should create the exercises of each training in the given order', async () => {
    await createProtocol()

    const exercises = storedExercisesOf('Treino A')
    expect(exercises.map((row) => row.name)).toEqual([SUPINO.name, UNKNOWN.name])
    expect(exercises.map((row) => row.order)).toEqual([0, 1])
  })

  it('should carry the prescription onto each exercise', async () => {
    await createProtocol()

    expect(storedExercisesOf('Treino A')[1]).toMatchObject({
      type: UNKNOWN.type,
      sets: UNKNOWN.sets,
      repetitions: UNKNOWN.repetitions,
      restInterval: UNKNOWN.restInterval,
      prescriptionMode: PrescriptionMode.REPS,
    })
  })

  it('should create no protocol template, training template or exercise template', async () => {
    await createProtocol()

    expect(prisma.trainingProtocolTemplate.create).not.toHaveBeenCalled()
    expect(prisma.trainingTemplate.create).not.toHaveBeenCalled()
    expect(prisma.exerciseTemplate.create).not.toHaveBeenCalled()
  })

  it('should write the protocol, trainings and exercises in one transaction', async () => {
    await createProtocol()

    expect(world.protocols).toHaveLength(1)
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(world.writesOutsideTransaction).toBe(0)
  })

  it('should mark the trainer first-protocol milestone', async () => {
    await createProtocol()

    expect(maybeMarkFirstProtocolCreated).toHaveBeenCalledWith(expect.objectContaining({ trainerId: TRAINER_ID }))
  })

  it('should return the protocol with each training carrying its exercises', async () => {
    const { data } = await createProtocol()

    expect(data.name).toBe(ROUTINE_NAME)
    expect(data.trainings.map((training) => training.name)).toEqual(['Treino A', 'Treino B'])
    expect(data.trainings[0].exercises.map((exercise) => exercise.name)).toEqual([SUPINO.name, UNKNOWN.name])
  })
})

describe('create_protocol links exercises to the library by name (AC 2)', () => {
  it('should copy the matched library link and media onto the student exercise', async () => {
    await createProtocol()

    expect(storedExercisesOf('Treino A')[0]).toMatchObject({
      exerciseTemplateId: PUBLIC_SUPINO.id,
      videoUrl: PUBLIC_SUPINO.videoUrl,
      gifUrl: PUBLIC_SUPINO.gifUrl,
      name: SUPINO.name,
    })
  })

  it('should copy only the techniques visible to the trainer from the matched library exercise', async () => {
    await createProtocol()

    expect(storedExercisesOf('Treino B')[0].advancedTechniqueLinks).toEqual({
      create: [{ advancedTechniqueId: DROP_SET_ID, order: 0 }],
    })
  })

  it('should keep an unmatched exercise free, without a library link', async () => {
    await createProtocol()

    const [, unmatched] = storedExercisesOf('Treino A')
    expect(unmatched.name).toBe(UNKNOWN.name)
    expect(unmatched.exerciseTemplateId ?? null).toBeNull()
  })

  it('should not create an exercise template for an unmatched exercise', async () => {
    await createProtocol({ trainings: [{ name: 'Treino A', category: TrainingCategory.STRENGTH, exercises: [UNKNOWN] }] })

    expect(storedExercisesOf('Treino A')).toHaveLength(1)
    expect(prisma.exerciseTemplate.create).not.toHaveBeenCalled()
  })
})

describe('create_protocol refusals (AC 3)', () => {
  it('should refuse a student linked to another trainer without writing', async () => {
    const result = await createProtocol({ assigneeId: OTHER_TRAINERS_STUDENT_ID })

    expect(result.success).toBe(false)
    expect([SubscriptionMessageCode.STUDENT_NOT_LINKED, PLATFORM_PLAN_ERRORS.STUDENT_BLOCKED_ON_PLAN.messageCode]).toContain(result.messageCode)
    expect(nothingWritten()).toBe(true)
  })

  it('should refuse a student blocked on the trainer plan without writing', async () => {
    const result = await createProtocol({ assigneeId: BLOCKED_STUDENT_ID })

    expect(result).toMatchObject({
      success: false,
      error: PLATFORM_PLAN_ERRORS.STUDENT_BLOCKED_ON_PLAN.code,
      messageCode: PLATFORM_PLAN_ERRORS.STUDENT_BLOCKED_ON_PLAN.messageCode,
    })
    expect(nothingWritten()).toBe(true)
  })

  it.each([
    ['an empty trainings list', []],
    ['a missing trainings list', undefined],
  ])('should refuse %s as a validation error without writing', async (_label, trainings) => {
    const validation = new ValidationAppError()

    const result = await createProtocol({ trainings })

    expect(result).toMatchObject({ success: false, error: validation.error, messageCode: validation.messageCode })
    expect(nothingWritten()).toBe(true)
  })

  it('should refuse an unknown training category without writing', async () => {
    const result = await createProtocol({
      trainings: [ROUTINE_INPUT.trainings[0], { name: 'Treino X', category: 'not-a-category', exercises: [REMADA] }],
    })

    expect(result).toMatchObject({ success: false, messageCode: expect.any(String) })
    expect(result.error).not.toBe(UNKNOWN_TOOL_ERROR)
    expect(nothingWritten()).toBe(true)
  })

  it('should refuse an unknown training level without writing', async () => {
    const result = await createProtocol({ trainingLevel: 'not-a-level' })

    expect(result).toMatchObject({ success: false, messageCode: expect.any(String) })
    expect(result.error).not.toBe(UNKNOWN_TOOL_ERROR)
    expect(nothingWritten()).toBe(true)
  })

  it('should tell the trainer why the routine was not created', async () => {
    stubExistingConversation(prisma, { messages: PRIOR_EXCHANGE })
    mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: { ...ROUTINE_INPUT, assigneeId: BLOCKED_STUDENT_ID } }))

    const result = await processAiChat(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID })

    expect(result.actionsExecuted).toEqual([expect.objectContaining({ tool: TOOL_NAME, success: false })])
    expect(result.message).toContain(FAILED_ACTION_PREFIX)
    expect(nothingWritten()).toBe(true)
  })
})

describe('create_protocol needs the trainer confirmation like any write tool (AC 4)', () => {
  it('should not create the routine on a first request without confirmation', async () => {
    mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: ROUTINE_INPUT, text: 'Vou criar a rotina.' }))

    const result = await processAiChat(USER_ID, { message: 'Monta uma rotina AB pra Ana' })

    expect(result.actionsExecuted).toEqual([])
    expect(result.message).toMatch(/confirm/i)
    expect(nothingWritten()).toBe(true)
  })

  it('should block "sim" when the last assistant message did not ask for confirmation', async () => {
    stubExistingConversation(prisma, { messages: PROPOSAL_WITHOUT_QUESTION })
    mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: ROUTINE_INPUT }))

    await processAiChat(USER_ID, { message: 'sim', conversationId: CONVERSATION_ID })

    expect(nothingWritten()).toBe(true)
  })

  it('should create the routine once the trainer confirms the proposal', async () => {
    stubExistingConversation(prisma, { messages: PRIOR_EXCHANGE })
    mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: ROUTINE_INPUT }))

    const result = await processAiChat(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID })

    expect(result.actionsExecuted).toEqual([expect.objectContaining({ tool: TOOL_NAME, success: true })])
    expect(world.protocols).toHaveLength(1)
  })
})

describe('create_protocol reply to the trainer (AC 5)', () => {
  it('should tell the trainer the routine was created for the student, with its trainings', async () => {
    stubExistingConversation(prisma, { messages: PRIOR_EXCHANGE })
    mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: ROUTINE_INPUT }))

    const result = await processAiChat(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID })

    expect(result.message).toContain(`Rotina "${ROUTINE_NAME}"`)
    expect(result.message).toContain('criada para o aluno')
    expect(result.message).toContain('2 treinos')
    expect(result.message).toContain('Treino A')
    expect(result.message).toContain('Treino B')
  })

  it('should warn when a training was created without the exercises the assistant promised', async () => {
    stubExistingConversation(prisma, { messages: LISTED_ROUTINE_PROPOSAL })
    mockChat.mockResolvedValue(toolResponse({
      name: AI_TOOLS.CREATE_PROTOCOL,
      input: { ...ROUTINE_INPUT, trainings: [ROUTINE_INPUT.trainings[0], { name: 'Treino B', category: TrainingCategory.STRENGTH }] },
    }))

    const result = await processAiChat(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID })

    expect(result.message).toContain('criada para o aluno')
    expect(result.message).toContain(MISSING_EXERCISES_WARNING)
  })

  it('should not warn when every training carries its exercises', async () => {
    stubExistingConversation(prisma, { messages: LISTED_ROUTINE_PROPOSAL })
    mockChat.mockResolvedValue(toolResponse({ name: AI_TOOLS.CREATE_PROTOCOL, input: ROUTINE_INPUT }))

    const result = await processAiChat(USER_ID, { message: CONFIRMATION, conversationId: CONVERSATION_ID })

    expect(result.message).toContain('criada para o aluno')
    expect(result.message).not.toContain(MISSING_EXERCISES_WARNING)
  })
})

describe('create_protocol status label (AC 9)', () => {
  it('should have the pt-BR label', () => {
    expect(ptBR.ai.toolStatus[AI_TOOLS.CREATE_PROTOCOL]).toBe(STUDENT_ROUTINE_LABEL_PT)
  })

  it('should have its own en-US label', () => {
    const label = enUS.ai.toolStatus[AI_TOOLS.CREATE_PROTOCOL]

    expect(typeof label).toBe('string')
    expect(label.trim()).not.toBe('')
    expect(label).not.toBe(TOOL_NAME)
    expect(label).not.toBe(STUDENT_ROUTINE_LABEL_PT)
  })

  it('should stream the pt-BR label while the tool runs', async () => {
    const statuses = await streamedStatuses('pt-BR')

    expect(statuses).toContain(`${STUDENT_ROUTINE_LABEL_PT}...`)
  })

  it('should stream the en-US label while the tool runs', async () => {
    const statuses = await streamedStatuses('en-US')

    expect(statuses).toContain(`${enUS.ai.toolStatus[AI_TOOLS.CREATE_PROTOCOL]}...`)
  })
})
