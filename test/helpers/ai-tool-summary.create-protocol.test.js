import { describe, it, expect } from 'vitest'
import { summarizeToolResult } from '../../src/helpers/ai-tool-summary.js'

const DEFAULT_EXERCISE_NAME = 'exercício'

const STUDENT_PROTOCOL = {
  id: 'protocol-1',
  name: 'Hipertrofia AB',
  type: null,
  assigneeId: 'student-1',
  protocolTemplateId: null,
  trainings: [
    {
      id: 'training-1',
      name: 'Treino A',
      weekDay: 'monday',
      exercises: [
        { id: 'ex-1', name: 'Supino reto', sets: 4, repetitions: { min: 8, max: 12 }, restInterval: 90, hasLoad: true, suggestedLoad: 40, trainingId: 'training-1' },
        { id: 'ex-2', exerciseTemplate: { name: 'Crucifixo' } },
        { id: 'ex-3' },
      ],
    },
    { id: 'training-2', name: 'Treino B', weekDay: 'wednesday', exercises: [] },
  ],
}

describe('summarizeToolResult for a protocol created straight on a student (create_protocol, AC 5)', () => {
  it('should summarize the protocol name and trainings count', () => {
    const result = summarizeToolResult({ success: true, data: STUDENT_PROTOCOL })

    expect(result).toMatchObject({ success: true, name: 'Hipertrofia AB', trainingsCount: 2 })
  })

  it('should count the exercises of a student training from training.exercises', () => {
    const [training] = summarizeToolResult({ success: true, data: STUDENT_PROTOCOL }).trainings

    expect(training).toMatchObject({ name: 'Treino A', weekDay: 'monday', exercisesCount: 3 })
  })

  it('should list the whitelisted fields of each student exercise', () => {
    const [training] = summarizeToolResult({ success: true, data: STUDENT_PROTOCOL }).trainings

    expect(training.exercises).toEqual([
      { name: 'Supino reto', sets: 4, repetitions: { min: 8, max: 12 }, restInterval: 90, hasLoad: true, suggestedLoad: 40 },
      { name: 'Crucifixo', sets: null, repetitions: null, restInterval: null, hasLoad: null, suggestedLoad: null },
      { name: DEFAULT_EXERCISE_NAME, sets: null, repetitions: null, restInterval: null, hasLoad: null, suggestedLoad: null },
    ])
  })

  it('should count zero exercises for a student training created without exercises', () => {
    const [, training] = summarizeToolResult({ success: true, data: STUDENT_PROTOCOL }).trainings

    expect(training).toEqual({ name: 'Treino B', weekDay: 'wednesday', exercisesCount: 0, exercises: [] })
  })

  it('should keep reading exercises from the training template when there is one', () => {
    const data = {
      name: 'Modelo',
      trainings: [{
        weekDay: 'friday',
        exercises: [],
        trainingTemplate: { name: 'Push', trainingTemplateExerciseTemplates: [{ name: 'Bench', sets: 3 }] },
      }],
    }

    const [training] = summarizeToolResult({ success: true, data }).trainings

    expect(training).toMatchObject({ name: 'Push', exercisesCount: 1, exercises: [expect.objectContaining({ name: 'Bench', sets: 3 })] })
  })
})
