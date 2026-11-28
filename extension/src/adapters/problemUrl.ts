import { parseChallengeUrl, problemIdFromUrl as hrProblemIdFromUrl } from './hackerrank'
import { isLeetCodeContestUrl, parseLeetCodeProblemUrl, problemIdFromLeetCodeUrl } from './leetcode'
import type { Platform } from './types'

const HACKERRANK_URL = /^https:\/\/(www\.)?hackerrank\.com\//i
const LEETCODE_URL = /^https:\/\/(www\.)?leetcode\.com\//i
const HR_ASSESSMENT = /^\/(tests?|skills-verification|certificate|certify)(\/|$)/i

export function isHackerRankUrl(url: string | undefined): boolean {
  return Boolean(url && HACKERRANK_URL.test(url))
}

export function isLeetCodeUrl(url: string | undefined): boolean {
  return Boolean(url && LEETCODE_URL.test(url))
}

export function isSupportedProblemUrl(url: string | undefined): boolean {
  return isHackerRankUrl(url) || isLeetCodeUrl(url)
}

export function platformFromUrl(url: string | undefined): Platform {
  if (isLeetCodeUrl(url)) return 'leetcode'
  if (isHackerRankUrl(url)) return 'hackerrank'
  return 'unknown'
}

export function problemIdFromUrl(url: string): string | null {
  if (isLeetCodeUrl(url)) return problemIdFromLeetCodeUrl(url)
  if (isHackerRankUrl(url)) return hrProblemIdFromUrl(url)
  return null
}

/** Why a tab can't be mentored, or null when it's a practice problem page. */
export function unsupportedReason(url: string | undefined): string | null {
  if (!url || !isSupportedProblemUrl(url)) {
    return 'Open a HackerRank challenge or LeetCode problem first'
  }
  if (isHackerRankUrl(url)) {
    if (HR_ASSESSMENT.test(new URL(url).pathname)) {
      return 'The mentor is off during HackerRank tests and certifications'
    }
    if (!parseChallengeUrl(url)) return 'Open a HackerRank challenge to start'
    return null
  }
  if (isLeetCodeContestUrl(url)) return 'The mentor is off during LeetCode contests'
  if (!parseLeetCodeProblemUrl(url)) return 'Open a LeetCode problem to start'
  return null
}
