import { describe, it, expect } from 'vitest'
import { STATIC_SYSTEM_PROMPT } from '../../src/services/ai-prompt.js'

const CREATE_PROTOCOL_MENTION = /create_protocol(?!_)/

describe('ai-prompt tool choice for a student routine (create_protocol, AC 6)', () => {
  it('should tell the model about create_protocol, not only create_protocol_template', () => {
    expect(STATIC_SYSTEM_PROMPT).toMatch(CREATE_PROTOCOL_MENTION)
  })
})
