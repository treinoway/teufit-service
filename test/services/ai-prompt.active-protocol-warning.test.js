import { describe, it, expect } from 'vitest'
import { STATIC_SYSTEM_PROMPT } from '../../src/services/ai-prompt.js'

const CREATE_PROTOCOL_MENTION = /create_protocol(?!_)/
const ACTIVE_ROUTINE_MENTION = /(protocolo|rotina)s? ativ[oa]s?/i
const WARN_INSTRUCTION = /avis|mencion|diga|dizer|inform|cite|citar|explique|deixe claro/i
const ROUTINE_NAME_MENTION = /\bnome\b/i
const STAYS_ACTIVE_ALONGSIDE = /junto|ao mesmo tempo|simultane|em paralelo|lado a lado|coexist|tambem (fica|ficara|vai ficar|estara)|continua(ra)? ativ|permanece(ra)? ativ|duas rotinas|dois protocolos/i
const PROPOSAL_OR_CONFIRMATION = /propost|propor|confirm/i

// Lines of the static prompt that tell the model to warn about an existing active routine when proposing create_protocol.
function activeRoutineWarningLines() {
  return STATIC_SYSTEM_PROMPT.split('\n').filter((line) =>
    CREATE_PROTOCOL_MENTION.test(line) && ACTIVE_ROUTINE_MENTION.test(line) && WARN_INSTRUCTION.test(line))
}

describe('ai-prompt warning about an existing active routine on create_protocol (AC 10)', () => {
  it('should have a rule telling the model to warn about the student active routine when proposing create_protocol', () => {
    expect(activeRoutineWarningLines()).not.toHaveLength(0)
  })

  it('should ask the warning to cite the active routine by name', () => {
    expect(activeRoutineWarningLines().some((line) => ROUTINE_NAME_MENTION.test(line))).toBe(true)
  })

  it('should say the new routine stays active alongside the existing one', () => {
    expect(activeRoutineWarningLines().some((line) => STAYS_ACTIVE_ALONGSIDE.test(line))).toBe(true)
  })

  it('should place the warning in the proposal, before the confirmation', () => {
    expect(activeRoutineWarningLines().some((line) => PROPOSAL_OR_CONFIRMATION.test(line))).toBe(true)
  })
})
