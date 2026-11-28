import type { ProblemContext } from './types'

export type NextProblem = { url: string; title: string | null }

export function applyNextProblem(ctx: ProblemContext, next: NextProblem | null): void {
  ctx.next_url = next?.url ?? null
  ctx.next_title = next?.title ?? null
}

export function absHref(href: string | null | undefined, pageUrl: string): string | null {
  if (!href || href.startsWith('javascript:')) return null
  try {
    const next = new URL(href, pageUrl)
    const page = new URL(pageUrl)
    if (next.host !== page.host) return null
    return next.href
  } catch {
    return null
  }
}

function linkLabel(el: Element): string {
  return (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '')
    .replace(/\s+/g, ' ')
    .trim()
}

const NEXT_LABEL = /^(next(\s+(question|challenge|problem))?)$/i
const NEXT_CONTAINS = /\bnext (question|challenge|problem)\b/i

export function hrefOf(el: Element | null): string | null {
  if (!el) return null
  const a = el.closest('a') ?? (el.tagName === 'A' ? el : el.querySelector('a'))
  return a instanceof HTMLAnchorElement ? a.getAttribute('href') : null
}

export function firstNextFromLabeledLinks(
  resolve: (href: string | null) => string | null,
): NextProblem | null {
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    const label = linkLabel(a)
    if (!label || !(NEXT_LABEL.test(label) || NEXT_CONTAINS.test(label))) continue
    const url = resolve(a.getAttribute('href'))
    if (!url) continue
    const title = NEXT_LABEL.test(label) ? null : label.replace(NEXT_CONTAINS, '').trim() || null
    return { url, title }
  }
  return null
}
