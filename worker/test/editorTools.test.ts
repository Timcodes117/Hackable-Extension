import { describe, expect, it } from 'vitest'
import { UserUtterances, changedHunks, numberLines, splitLines, validateCall } from '../src/editorTools'

describe('validateCall', () => {
  it('rejects write_code when the student did not ask for code', () => {
    const [payload, why] = validateCall('write_code', { code: 'x = 1', summary: 'set x' }, new UserUtterances())
    expect(payload).toBeNull()
    expect(why).toMatch(/has not explicitly asked/)
  })

  it('allows a small write_code after an explicit ask', () => {
    const u = new UserUtterances()
    u.add('can you write the loop for me')
    const [payload, why] = validateCall('write_code', { code: '```py\nfor i in range(3):\n    pass\n```', summary: 'loop', after_line: 2 }, u)
    expect(why).toBeNull()
    expect(payload).toMatchObject({ action: 'write_code', after_line: 2, code: 'for i in range(3):\n    pass' })
  })

  it('blocks a full-solution dump unless asked for the full answer', () => {
    const u = new UserUtterances()
    u.add('write the code')
    const [, why] = validateCall('write_code', { code: 'a', summary: 'the complete solution', replace_start_line: 1, replace_end_line: 20 }, u)
    expect(why).toMatch(/complete solution dump/)
    u.add('just give me the full solution')
    const [ok] = validateCall('write_code', { code: 'a', summary: 'the complete solution' }, u)
    expect(ok?.action).toBe('write_code')
  })

  it('formats comments and pseudocode like the Python version', () => {
    const [c] = validateCall('insert_comment', { text: '# first\n\n// second', after_line: '3', anchor_text: 'x' }, new UserUtterances())
    expect(c).toEqual({ action: 'insert_comment', after_line: 3, anchor_text: 'x', kind: 'hint', lines: ['first', 'second'] })
    const [p] = validateCall('insert_pseudocode', { steps: ['read input', '', 'loop'], after_line: 1, anchor_text: '' }, new UserUtterances())
    expect(p?.lines).toEqual(['1. read input', '2. loop'])
  })

  it('refuses screenshots that only want to read the code', () => {
    const [, why] = validateCall('request_screenshot', { reason: 'I want to look at their code' }, new UserUtterances())
    expect(why).toMatch(/CURRENT_CODE is the editor/)
    const [ok] = validateCall('request_screenshot', { reason: 'The diagram is not in the text' }, new UserUtterances())
    expect(ok?.action).toBe('request_screenshot')
  })

  it('forgets utterances after the window', () => {
    let now = 0
    const u = new UserUtterances(120_000, () => now)
    u.add('write the code')
    now = 121_000
    expect(u.askedForCode()).toBe(false)
  })
})

describe('line helpers', () => {
  it('splits like Python splitlines', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitLines('')).toEqual([])
    expect(splitLines('a\r\nb')).toEqual(['a', 'b'])
  })

  it('numbers lines with padding', () => {
    const code = Array.from({ length: 10 }, (_, i) => `l${i}`).join('\n')
    expect(numberLines(code).split('\n')[0]).toBe(' 1| l0')
    expect(numberLines('')).toBe('1| ')
  })

  it('builds hunks for small edits and gives up on big ones', () => {
    expect(changedHunks('a\nb\nc', 'a\nb\nc')).toEqual([])
    expect(changedHunks('a\nb\nc', 'a\nB\nc')).toEqual(['2-2:\n2| B'])
    expect(changedHunks('a\nb\nc', 'a\nc')).toEqual(['2: (deleted 1 line(s) that were here)'])
    expect(changedHunks('a', 'a\nx\ny')).toEqual(['2-3:\n2| x\n3| y'])
    const big = Array.from({ length: 50 }, (_, i) => `n${i}`).join('\n')
    expect(changedHunks('a', big)).toBeNull()
  })
})
