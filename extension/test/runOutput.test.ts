// @vitest-environment jsdom
/**
 * The run-result readers depend on each site's markup and English labels. The
 * fixtures hold the parts of the page they rely on; when a site changes its
 * layout, update the fixture from the live page and fix the reader.
 */
import { beforeAll, beforeEach, expect, test } from 'vitest'
import { extractRunOutput } from '../src/adapters/hackerrank'
import { extractLeetCodeRunOutput } from '../src/adapters/leetcode'
import { looksSolved } from '../src/lib/runStatus'
import hackerrankRun from './fixtures/hackerrank-run.html?raw'
import hackerrankSubmit from './fixtures/hackerrank-submit.html?raw'
import leetcodeRun from './fixtures/leetcode-run.html?raw'
import leetcodeSubmit from './fixtures/leetcode-submit.html?raw'

// jsdom has no layout: give every element a size, and innerText its text.
beforeAll(() => {
  HTMLElement.prototype.getBoundingClientRect = () => ({ width: 100, height: 100 }) as DOMRect
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { get: () => 100 })
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    get(this: HTMLElement) {
      return this.textContent
    },
  })
})

beforeEach(() => {
  document.body.innerHTML = ''
})

test('LeetCode: no result yet', () => {
  expect(extractLeetCodeRunOutput()).toBeNull()
})

test('LeetCode: Run result', () => {
  document.body.innerHTML = leetcodeRun
  const out = extractLeetCodeRunOutput()
  expect(out).toMatch(/^Wrong Answer/)
  expect(out).toContain('[3,2,4]')
  expect(out).toContain('[1,2]')
})

test('LeetCode: Run result is still found when the layout path changes', () => {
  document.body.innerHTML = leetcodeRun.replaceAll('data-layout-path', 'data-something-else')
  expect(extractLeetCodeRunOutput()).toMatch(/^Wrong Answer/)
})

test('LeetCode: a failed Submit wins over an older accepted Run', () => {
  document.body.innerHTML = leetcodeSubmit
  const out = extractLeetCodeRunOutput()
  expect(out).toBe(
    [
      'Wrong Answer (41 / 63 testcases passed)',
      'Last Executed Input:\nnums = [3,3]\ntarget = 6',
      'Output:\n[0,0]',
      'Expected:\n[0,1]',
    ].join('\n\n'),
  )
  expect(looksSolved(out)).toBe(false)
})

test('HackerRank: no result yet', () => {
  expect(extractRunOutput()).toBeNull()
})

test('HackerRank: Run result with a failed case', () => {
  document.body.innerHTML = hackerrankRun
  expect(extractRunOutput()).toBe(
    [
      'Result of: Run Code',
      'Test cases: Sample Test case 0: Passed; Sample Test case 1: Failed',
      'Details shown for Sample Test case 1:',
      'Compiler Message:\nWrong Answer',
      'Input (stdin):\n3\n1 2 3',
      'Your Output (stdout):\n(empty)',
      'Expected Output:\n6',
    ].join('\n'),
  )
})

test('HackerRank: accepted Submit', () => {
  document.body.innerHTML = hackerrankSubmit
  const out = extractRunOutput()
  expect(out).toContain('Result of: Submit Code')
  expect(out).toContain('Congratulations — You have earned 10.00 points!')
  expect(out).toContain('Test case 1: Passed (hidden)')
  expect(looksSolved(out)).toBe(true)
})
