import { parseContext, type ProblemContext } from '../src/models'

export const META = JSON.stringify({
  name: 'twoSum',
  params: [{ name: 'nums', type: 'integer[]' }, { name: 'target', type: 'integer' }],
  return: { type: 'integer[]', size: 2 },
})

export function leetcode(over: Partial<ProblemContext> = {}): ProblemContext {
  return parseContext({
    platform: 'leetcode',
    problem_id: 'two-sum',
    title: 'Two Sum',
    language: 'Python3',
    description_text: 'Return indices of the two numbers.',
    examples: ['Input: nums = [2,7,11,15], target = 9\nOutput: [0,1]\nExplanation: because', 'Input: nums = [3,3], target = 6\nOutput: [0,1]'],
    meta_data: META,
    current_code: 'class Solution:\n    pass',
    ...over,
  })!
}
