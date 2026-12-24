import { describe, expect, it, vi } from 'vitest'
import { parseContext, type ProblemContext } from '../src/models'
import type { RunnerJob, RunnerResult, TestRun } from '../src/runner/container'
import { diagnose, studentLines } from '../src/runner/diagnose'
import { assemble, parseArgs, runnerLanguage, sameAnswer, toProblem } from '../src/runner/problem'
import { referenceKey, solve } from '../src/runner/reference'
import { readSiteResult, siteTestCase } from '../src/runner/siteResult'
import { META, leetcode } from './fixtures'

function hackerrank(over: Partial<ProblemContext> = {}): ProblemContext {
  return parseContext({
    platform: 'hackerrank',
    problem_id: 'add',
    language: 'Python 3',
    examples: ['Sample Input:\n1 2', 'Sample Output:\n3'],
    harness_code: "[Runs BEFORE the student's code]\nimport os\nimport sys\n\n[Runs AFTER the student's code]\nif __name__ == '__main__':\n    print(add(*map(int, input().split())))",
    current_code: 'def add(a, b):\n    return a + b',
    ...over,
  })!
}

const ok = (output: string): TestRun => ({ status: 'ok', output, stdout: '', stderr: '', ms: 1 })
const bad = (stderr: string): TestRun => ({ status: 'error', output: '', stdout: '', stderr, ms: 1 })
const results = (...r: TestRun[]): RunnerResult => ({ compile_error: null, results: r })

describe('reading the problem', () => {
  it.each([
    ['leetcode', 'Python3', 'python'],
    ['leetcode', 'Python', null], // Python 2
    ['hackerrank', 'Python 2', null],
    ['hackerrank', 'Pypy 3', 'python'],
    ['hackerrank', 'JavaScript (Node.js)', 'javascript'],
    ['leetcode', 'TypeScript', null],
    ['hackerrank', 'Java 15', 'java'],
    ['hackerrank', 'C++20', 'cpp'],
    ['leetcode', 'C', null],
    ['leetcode', 'C#', null],
  ] as const)('%s %s', (platform, language, want) => {
    expect(runnerLanguage(leetcode({ platform, language }))).toBe(want)
  })

  it('takes LeetCode examples from <pre> blocks or from the statement', () => {
    const want = [
      { input: [[2, 7, 11, 15], 9], expected: '[0,1]' },
      { input: [[3, 3], 6], expected: '[0,1]' },
    ]
    expect(toProblem(leetcode())!.examples).toEqual(want)
    const statement = 'Text.\n\nExample 1:\n\nInput: nums = [2,7,11,15], target = 9\n\nOutput: [0,1]\n\nExample 2:\n\nInput: nums = [3,3], target = 6\n\nOutput: [0,1]\n\nConstraints:'
    expect(toProblem(leetcode({ examples: ['Example 1:\n[2,7,11,15]\n9'], description_text: statement }))!.examples).toEqual(want)
  })

  it('declines what it cannot judge', () => {
    expect(toProblem(leetcode({ meta_data: null }))).toBeNull()
    expect(toProblem(leetcode({ meta_data: JSON.stringify({ classname: 'LRUCache', methods: [] }) }))).toBeNull()
    expect(toProblem(leetcode({ meta_data: JSON.stringify({ ...JSON.parse(META), manual: true }) }))).toBeNull()
    // In-place problems with a custom judge: "Output: 2, nums = [1,2,_]".
    expect(toProblem(leetcode({ examples: ['Input: nums = [1,1,2], target = 0\nOutput: 2, nums = [1,2,_]'] }))).toBeNull()
    expect(toProblem(hackerrank({ examples: [] }))).toBeNull()
  })

  it('reads arguments whose strings look like other arguments', () => {
    expect(parseArgs('s = "a, t = b", t = "x"', ['s', 't'])).toBeNull()
    expect(parseArgs('s = "ab", t = "x"', ['s', 't'])).toEqual(['ab', 'x'])
    expect(parseArgs('nums = [1,\n2]\nk = 3', ['nums', 'k'])).toEqual([[1, 2], 3])
    expect(parseArgs('n = 12345678901234567890', ['n'])).toBeNull()
  })

  it('adds HackerRank glue once and knows how far it shifts lines', () => {
    const p = toProblem(hackerrank())!
    const added = assemble(p, 'def add(a, b):\n    return a + b')
    expect(added.code).toMatch(/^import os\nimport sys\ndef add[\s\S]*print\(add/)
    expect(added.lineOffset).toBe(2)
    expect(assemble(p, added.code)).toEqual({ code: added.code, lineOffset: 0 })
  })

  it('compares answers the way the sites do', () => {
    const p = toProblem(leetcode())!
    expect(sameAnswer(p, '[0,1]', '[0, 1]')).toBe(true)
    expect(sameAnswer(p, '[0,1]', '[1,0]')).toBe(false)
    expect(sameAnswer({ ...p, anyOrder: true }, '[[1,2],[3]]', '[[3],[2,1]]')).toBe(true)
    expect(sameAnswer({ ...p, anyOrder: true }, '[1,1,2]', '[1,2,2]')).toBe(false)
    const h = toProblem(hackerrank())!
    expect(sameAnswer(h, '3 \n4', '3\n4\n\n')).toBe(true)
    expect(sameAnswer(h, '0.333333', '0.33333334')).toBe(true)
    expect(sameAnswer(h, '3', '3.0')).toBe(false)
  })
})

describe('reading the site result', () => {
  it('LeetCode submission', () => {
    const ctx = leetcode({ run_output: 'Wrong Answer (57 / 63 testcases passed)\n\nInput:\nnums = [3,2,4]\ntarget = 6\n\nOutput:\n[0,0]\n\nExpected:\n[1,2]' })
    expect(readSiteResult(ctx)).toEqual({ outcome: 'failed', verdict: 'Wrong Answer' })
    expect(siteTestCase(toProblem(ctx)!, ctx)).toEqual({ input: [[3, 2, 4], 6], expected: '[1,2]' })
  })

  it('LeetCode run panel', () => {
    const ctx = leetcode({ run_output: 'Wrong Answer\nRuntime: 0 ms\nCase 1\nCase 2\nInput\nnums =\n[3,2,4]\ntarget =\n6\nStdout\nhi\nOutput\n[]\nExpected\n[1,2]\nContribute a testcase' })
    expect(siteTestCase(toProblem(ctx)!, ctx)).toEqual({ input: [[3, 2, 4], 6], expected: '[1,2]' })
  })

  it('HackerRank panel', () => {
    const ctx = hackerrank({
      run_output: 'Result of: Submit Code\nTest cases: Test case 0: Passed; Test case 1: Failed\nDetails shown for Test case 1:\nCompiler Message:\nWrong Answer\nInput (stdin):\n5 6\nYour Output (stdout):\n10\nExpected Output:\n11',
    })
    expect(readSiteResult(ctx)).toEqual({ outcome: 'failed', verdict: 'Wrong Answer' })
    expect(siteTestCase(toProblem(ctx)!, ctx)).toEqual({ input: '5 6\n', expected: '11' })
  })

  it('does not treat a pass, an empty panel or a cut-off input as a failure to run', () => {
    expect(readSiteResult(leetcode({ run_output: 'Accepted\nRuntime: 0 ms' })).outcome).toBe('passed')
    expect(readSiteResult(leetcode({ run_output: null })).outcome).toBe('unknown')
    expect(readSiteResult(hackerrank({ run_output: 'Test cases: Test case 0: Passed' })).outcome).toBe('passed')
    const cut = leetcode({ run_output: 'Wrong Answer\n\nInput:\nnums = [1,2\n…(truncated)\n\nExpected:\n[1]' })
    expect(siteTestCase(toProblem(cut)!, cut)).toBeNull()
  })
})

describe('reference solutions', () => {
  const draft = { approach: 'map', complexity: 'O(n)', edge_cases: ['dups'], solution: 'SOLUTION', checker: 'CHECKER', tests: ['[[1,2],3]', '[[0],0]', 'junk', '[1]'] }
  const p = toProblem(leetcode())!

  it('keeps only edge cases that both programs agree on', async () => {
    const run = vi.fn(async (job: RunnerJob) =>
      job.code === 'SOLUTION' ? results(ok('[0,1]'), ok('[0,1]'), ok('[0,1]'), ok('[]')) : results(ok('[0,1]'), ok('[0,1]'), ok('[0,1]'), bad('constraint')),
    )
    const ref = await solve(p, leetcode(), { generate: async () => draft, run })
    expect(ref?.tests).toEqual([{ input: [[1, 2], 3], expected: '[0,1]' }])
    expect(run.mock.calls[0]![0].tests).toHaveLength(4)
  })

  it('tells the model what failed, and gives up after three tries', async () => {
    const generate = vi.fn(async (_prompt: string) => draft)
    const ref = await solve(p, leetcode(), { generate, run: async () => results(ok('[9]'), ok('[0,1]')) })
    expect(ref).toBeNull()
    expect(generate).toHaveBeenCalledTimes(3)
    expect(generate.mock.calls[1]![0]).toMatch(/failed on nums = \[2,7,11,15\], target = 9\nExpected \[0,1\]\nIt returned \[9\]/)
  })

  it('does not store a verdict when the sandbox itself breaks', async () => {
    await expect(solve(p, leetcode(), { generate: async () => draft, run: async () => { throw new Error('down') } })).rejects.toThrow('down')
  })

  it('gives an altered statement its own cache entry', async () => {
    const key = (c: ProblemContext) => referenceKey(toProblem(c)!, c)
    expect(await key(leetcode())).toBe(await key(leetcode({ current_code: 'other', run_output: 'x' })))
    expect(await key(leetcode())).not.toBe(await key(leetcode({ description_text: 'Return the opposite.' })))
    expect(await key(leetcode())).not.toBe(await key(leetcode({ language: 'Java' })))
  })
})

describe('diagnosis', () => {
  const p = toProblem(leetcode())!
  const ref = { code: 'SECRET', approach: 'hash map', complexity: 'O(n)', edgeCases: [], tests: [{ input: [[0, 0], 0], expected: '[0,1]' }] }
  const site = { verdict: 'Wrong Answer', test: { input: [[3, 3], 6], expected: '[0,1]' } }

  it('reports the first failing input and never the expected outputs to the sandbox', async () => {
    const run = vi.fn(async (_job: RunnerJob) => results(ok('[0,0]'), ok('[0,1]'), bad('  File "solution.py", line 2, in twoSum\nIndexError: x')))
    const text = await diagnose(p, 'a\nb', site, ref, run)
    // The site's case is also example 2, so it runs once.
    expect(run.mock.calls[0]![0].tests).toEqual([[[3, 3], 6], [[2, 7, 11, 15], 9], [[0, 0], 0]])
    expect(JSON.stringify(run.mock.calls[0]![0])).not.toContain('expected')
    expect(text).toContain('1 of 3 tests passed')
    expect(text).toMatch(/the case the site showed\):\nnums = \[3,3\], target = 6\n\nExpected:\n\[0,1\]\n\nTheir code gave:\n\[0,0\]/)
    expect(text).not.toContain('SECRET')
  })

  it('does not call a different valid answer wrong', async () => {
    const text = await diagnose({ ...p, manyAnswers: true }, 'a', site, null, async () => results(ok('[1,0]'), ok('[0,1]')))
    expect(text).toContain('may also be valid')
    expect(text).not.toContain('First failing input')
  })

  it('says so when it cannot reproduce the failure, or it is about speed', async () => {
    const pass = async () => results(ok('[0,1]'), ok('[0,1]'), ok('[0,1]'))
    expect(await diagnose(p, 'a', site, ref, pass)).toContain('do not name a cause')
    expect(await diagnose(p, 'a', { ...site, verdict: 'Time Limit Exceeded' }, ref, pass)).toContain('The verified solution is O(n)')
  })

  it('treats a compile error only the sandbox sees as a version difference', async () => {
    const broken = async () => ({ compile_error: 'solution.py line 1', results: [] })
    expect(await diagnose(p, 'a', site, ref, broken)).toContain('version difference')
    expect(await diagnose(p, 'a', { ...site, verdict: 'Compile Error' }, ref, broken)).not.toContain('version difference')
  })

  it('numbers lines as the student sees them', () => {
    expect(studentLines('File "solution.py", line 5, in f', 3, 4)).toBe('File "solution.py", line 2, in f')
    expect(studentLines('Solution.java:9: error', 3, 4)).toBe("Solution.java:(the site's own code): error")
    expect(studentLines('/tmp/src-a_1/solution.js:2', 0, 4)).toBe('solution.js:2')
  })
})
