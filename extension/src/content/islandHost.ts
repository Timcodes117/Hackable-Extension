import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { unsupportedReason } from '../adapters/problemUrl'
import { SHOW_ISLAND } from './islandMessages'
import { TriggerChrome, type TriggerMatch } from './TriggerChrome'

const HOST_ID = 'hackableai-island-host'
const TRIGGER_ID = 'hackableai-island-trigger'
const WRAP_ID = 'hackableai-island-trigger-wrap'
const DIVIDER_ID = 'hackableai-island-divider'
const STYLE_ID = 'hackableai-island-trigger-style'
const ISLAND_Z = '2147483647'
const COLLAPSED = { width: 400, height: 96 }

type IslandMsg = {
  type: 'hackableai-island'
  open?: boolean
  dock?: 'top' | 'bottom'
  width?: number
  height?: number
  hide?: boolean
}

type Anchor = {
  parent: HTMLElement
  before: Element | null
  sibling: HTMLElement | null
}

let ensureTimer = 0
let lastHref = ''
let islandHooked = false
let lastToggleAt = 0
let triggerRoot: Root | null = null
let lastMatch: TriggerMatch = {}

function isLeetCode(): boolean {
  return /leetcode\.com$/i.test(location.hostname)
}

function onProblemPage(): boolean {
  return unsupportedReason(location.href) == null
}

function firstByText(selector: string, pattern: RegExp, maxLen = 48): HTMLElement | null {
  return (
    Array.from(document.querySelectorAll<HTMLElement>(selector)).find((el) => {
      const t = el.textContent?.replace(/\s+/g, ' ').trim() || ''
      return pattern.test(t) && t.length <= maxLen && el.getBoundingClientRect().width > 0
    }) ?? null
  )
}

function ownKids(parent: HTMLElement): HTMLElement[] {
  return Array.from(parent.children).filter(
    (el): el is HTMLElement =>
      el instanceof HTMLElement && el.id !== TRIGGER_ID && el.id !== WRAP_ID && el.id !== DIVIDER_ID,
  )
}

function isDividerLike(el: HTMLElement): boolean {
  if (el.matches('button, a, input, select')) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.width <= 8 && r.height >= 8 && r.height <= 36
}

function isRunOrSubmit(el: HTMLElement): boolean {
  return Boolean(
    el.matches(
      '[data-e2e-locator="console-run-button"], [data-e2e-locator="console-submit-button"]',
    ) ||
      el.querySelector(
        '[data-e2e-locator="console-run-button"], [data-e2e-locator="console-submit-button"]',
      ),
  )
}

function leetCodeSubmitCluster(submit: HTMLElement): HTMLElement {
  const run = document.querySelector<HTMLElement>('[data-e2e-locator="console-run-button"]')
  const ide = document.getElementById('ide-top-btns')
  if (run) {
    const shared = closestSharedParent(submit, run)
    if (
      shared &&
      shared !== ide &&
      shared !== document.body &&
      shared !== document.documentElement
    ) {
      const tight = ownKids(shared).every(
        (kid) => kid.id === TRIGGER_ID || kid.id === DIVIDER_ID || isRunOrSubmit(kid) || isDividerLike(kid),
      )
      if (tight) return shared
    }
  }
  let cluster = submit
  while (
    cluster.parentElement &&
    cluster.parentElement !== ide &&
    ownKids(cluster.parentElement).length === 1
  ) {
    cluster = cluster.parentElement
  }
  return cluster
}

function findLeetCodeAnchor(): Anchor | null {
  const submit = document.querySelector<HTMLElement>('button[data-e2e-locator="console-submit-button"]')
  if (submit?.parentElement) {
    const cluster = leetCodeSubmitCluster(submit)
    const parent = cluster.parentElement
    if (parent && cluster !== parent) {
      return { parent, before: cluster, sibling: submit }
    }
  }
  const ide = document.querySelector<HTMLElement>('#ide-top-btns')
  if (ide) {
    const btn = ide.querySelector<HTMLElement>('button')
    return { parent: ide, before: btn, sibling: btn }
  }
  const premium = firstByText('a, button', /^premium$/i)
  if (premium?.parentElement) {
    return { parent: premium.parentElement, before: premium, sibling: premium }
  }
  return null
}

function closestSharedParent(a: HTMLElement, b: HTMLElement): HTMLElement | null {
  const seen = new Set<HTMLElement>()
  for (let node: HTMLElement | null = a; node; node = node.parentElement) seen.add(node)
  for (let node: HTMLElement | null = b; node; node = node.parentElement) {
    if (seen.has(node)) return node
  }
  return null
}

function hackerRankToolbar(start: HTMLElement, members: HTMLElement[]): HTMLElement {
  let node: HTMLElement | null = start
  while (node && node !== document.body && node !== document.documentElement) {
    const hits = members.filter((item) => node!.contains(item)).length
    const kids = Array.from(node.children).filter((el) => el.id !== TRIGGER_ID && el.id !== WRAP_ID && el.id !== DIVIDER_ID)
    if (hits >= 2 && kids.length >= 2) return node
    node = node.parentElement
  }
  return start
}

function firstToolbarChild(parent: HTMLElement): Element | null {
  return Array.from(parent.children).find((el) => el.id !== TRIGGER_ID && el.id !== WRAP_ID && el.id !== DIVIDER_ID) ?? null
}

function findHackerRankAnchor(): Anchor | null {
  const theme = firstByText('button, a, [role="button"], span, label', /^change\s*theme$/i)
  const langLabel = firstByText('span, label, button, p', /^language$/i)
  const langWrap = document.querySelector<HTMLElement>('.select-language')
  const members = [theme, langLabel, langWrap].filter((el): el is HTMLElement => Boolean(el))
  let parent =
    (theme && langWrap && closestSharedParent(theme, langWrap)) ||
    (theme && langLabel && closestSharedParent(theme, langLabel)) ||
    (langLabel && langWrap && closestSharedParent(langLabel, langWrap)) ||
    theme?.parentElement ||
    langLabel?.parentElement ||
    langWrap?.parentElement ||
    document.querySelector<HTMLElement>(
      '.hr-monaco-editor-header, [class*="editor-header"], [class*="monaco-editor-header"]',
    )
  if (!parent) return null
  if (members.length >= 2) parent = hackerRankToolbar(parent, members)
  return {
    parent,
    before: firstToolbarChild(parent),
    sibling: theme ?? langLabel ?? langWrap,
  }
}

function injectTriggerStyle() {
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    document.documentElement.appendChild(style)
  }
  style.textContent = `
    #${HOST_ID} {
      position: fixed !important;
      z-index: ${ISLAND_Z} !important;
      isolation: isolate;
      pointer-events: none;
    }
    #${HOST_ID}.is-appearing {
      animation: hackableai-island-rise 0.58s cubic-bezier(0.32, 0.72, 0, 1) both;
    }
    #${HOST_ID}[data-dock="top"].is-appearing {
      animation-name: hackableai-island-drop;
    }
    #${HOST_ID}.is-leaving {
      animation: hackableai-island-sink 0.36s cubic-bezier(0.32, 0.72, 0, 1) both;
    }
    #${HOST_ID}[data-dock="top"].is-leaving {
      animation-name: hackableai-island-lift;
    }
    @keyframes hackableai-island-rise {
      from { opacity: 0; transform: translateX(-50%) translateY(120%); }
      to { opacity: 1; transform: translateX(-50%) translateY(0); }
    }
    @keyframes hackableai-island-drop {
      from { opacity: 0; transform: translateX(-50%) translateY(-120%); }
      to { opacity: 1; transform: translateX(-50%) translateY(0); }
    }
    @keyframes hackableai-island-sink {
      from { opacity: 1; transform: translateX(-50%) translateY(0); }
      to { opacity: 0; transform: translateX(-50%) translateY(120%); }
    }
    @keyframes hackableai-island-lift {
      from { opacity: 1; transform: translateX(-50%) translateY(0); }
      to { opacity: 0; transform: translateX(-50%) translateY(-120%); }
    }
    @media (prefers-reduced-motion: reduce) {
      #${HOST_ID}.is-appearing,
      #${HOST_ID}.is-leaving { animation: none !important; }
    }
    #${HOST_ID} iframe {
      position: relative;
      z-index: ${ISLAND_Z};
      pointer-events: auto;
    }
    #${WRAP_ID} {
      display: inline-flex;
      align-items: center;
      align-self: center;
      overflow: visible;
      line-height: 0;
    }
    #${WRAP_ID}[data-site="hackerrank"] {
      margin: 0 8px 0 0;
    }
    #${TRIGGER_ID} {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 0 12px;
      height: 32px;
      border-radius: 999px;
      border: 1px solid #e5e5ea;
      background: #fff;
      color: #111;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      line-height: 1;
      white-space: nowrap;
      cursor: pointer;
      vertical-align: middle;
      user-select: none;
      position: relative;
      z-index: 2;
      pointer-events: auto;
      transition:
        background 0.2s ease,
        color 0.2s ease,
        border-color 0.2s ease,
        box-shadow 0.2s ease;
    }
    #${TRIGGER_ID} .hackableai-orb {
      width: 20px;
      height: 20px;
      border-radius: 8px;
      flex: 0 0 20px;
      display: block;
      object-fit: cover;
      pointer-events: none;
    }
    #${TRIGGER_ID}[data-site="hackerrank"] {
      margin: 0;
      padding: 9px 11px 9px 9px;
      height: auto;
      min-height: 32px;
      gap: 5px;
      border: 1px solid #000;
      border-radius: 999px;
      background: #000;
      color: #f5f5f7;
      font-family: "SF Pro Text", "Segoe UI", "Open Sans", sans-serif;
      font-size: 11px;
      font-weight: 300;
      letter-spacing: 0.02em;
      align-self: center;
      line-height: 1;
      box-shadow: 0 8px 20px rgb(0 0 0 / 0.32);
    }
    #${TRIGGER_ID}[data-site="hackerrank"]:hover {
      background: #111;
      box-shadow: 0 10px 24px rgb(0 0 0 / 0.38);
    }
    #${TRIGGER_ID}[data-site="hackerrank"].is-open {
      background: #000;
      box-shadow: 0 8px 20px rgb(0 0 0 / 0.4);
    }
    #${TRIGGER_ID}[data-site="leetcode"] {
      margin: 0 8px 0 0;
      padding: 0 8px 0 7px;
      gap: 5px;
      border: 0;
      outline: none;
      box-shadow: none;
      border-radius: 0;
      background: transparent;
      color: #eff2f6;
      font-weight: 500;
      letter-spacing: 0;
      line-height: normal;
      align-self: center;
    }
    #${TRIGGER_ID}[data-site="leetcode"]:hover,
    #${TRIGGER_ID}[data-site="leetcode"].is-open {
      background: rgb(255 255 255 / 0.08);
      border: 0;
      box-shadow: none;
    }
    #${WRAP_ID}[data-fallback="1"],
    #${TRIGGER_ID}[data-fallback="1"] {
      position: fixed;
      top: 12px;
      right: 16px;
      z-index: ${ISLAND_Z};
    }
  `
}

function matchFromSibling(sibling: HTMLElement | null): TriggerMatch {
  if (!sibling) return {}
  const cs = getComputedStyle(sibling)
  if (isLeetCode()) {
    return {
      fontFamily: cs.fontFamily || undefined,
      fontSize: cs.fontSize || undefined,
      lineHeight: cs.lineHeight !== 'normal' ? cs.lineHeight : undefined,
      height: cs.height !== 'auto' ? cs.height : undefined,
      paddingTop: cs.paddingTop,
      paddingBottom: cs.paddingBottom,
    }
  }
  return { fontFamily: cs.fontFamily || undefined }
}

function triggerWrap(): HTMLElement {
  let wrap = document.getElementById(WRAP_ID)
  if (!wrap) {
    wrap = document.createElement('div')
    wrap.id = WRAP_ID
  }
  return wrap
}

function renderTrigger(wrap: HTMLElement, match?: TriggerMatch) {
  if (match) lastMatch = match
  wrap.dataset.site = isLeetCode() ? 'leetcode' : 'hackerrank'
  if (!triggerRoot) triggerRoot = createRoot(wrap)
  triggerRoot.render(
    createElement(TriggerChrome, {
      triggerId: TRIGGER_ID,
      site: isLeetCode() ? 'leetcode' : 'hackerrank',
      open: islandVisible(),
      fallback: wrap.dataset.fallback === '1',
      match: lastMatch,
    }),
  )
}

function islandVisible(): boolean {
  const host = document.getElementById(HOST_ID)
  return Boolean(host && host.dataset.visible === '1' && host.style.display !== 'none')
}

function syncTriggerState() {
  const wrap = document.getElementById(WRAP_ID)
  if (wrap) renderTrigger(wrap)
}

function raiseIsland(host: HTMLElement) {
  host.style.zIndex = ISLAND_Z
  host.style.isolation = 'isolate'
  if (document.documentElement.lastElementChild !== host) {
    document.documentElement.appendChild(host)
  }
}

function playHostMotion(host: HTMLElement, kind: 'appearing' | 'leaving') {
  host.classList.remove('is-appearing', 'is-leaving')
  void host.offsetWidth
  host.classList.add(kind === 'appearing' ? 'is-appearing' : 'is-leaving')
}

function hideIsland() {
  const host = document.getElementById(HOST_ID)
  if (!host) return
  host.dataset.visible = '0'
  playHostMotion(host, 'leaving')
  const frame = host.querySelector('iframe')
  try {
    frame?.contentWindow?.postMessage({ type: 'hackableai-island', stop: true }, '*')
  } catch {
    /* iframe already gone */
  }
  syncTriggerState()
  window.setTimeout(() => {
    document.getElementById(HOST_ID)?.remove()
    syncTriggerState()
  }, 380)
}

function showIsland() {
  const host = document.getElementById(HOST_ID) ?? createIslandHost()
  host.style.display = 'block'
  host.dataset.visible = '1'
  host.classList.remove('is-leaving')
  raiseIsland(host)
  playHostMotion(host, 'appearing')
  syncTriggerState()
}

function toggleIsland() {
  const now = Date.now()
  if (now - lastToggleAt < 280) return
  lastToggleAt = now
  if (islandVisible()) hideIsland()
  else showIsland()
}

function eventOnTrigger(event: Event): boolean {
  return (
    event.target instanceof Element &&
    Boolean(event.target.closest(`#${TRIGGER_ID}, #${WRAP_ID}`))
  )
}

function hookTriggerInput() {
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (event.button !== 0 || !eventOnTrigger(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      toggleIsland()
    },
    true,
  )
  document.addEventListener(
    'click',
    (event) => {
      if (!eventOnTrigger(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    },
    true,
  )
  document.addEventListener(
    'keydown',
    (event) => {
      if ((event.key !== 'Enter' && event.key !== ' ') || !eventOnTrigger(event)) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      toggleIsland()
    },
    true,
  )
}

function unmountTrigger() {
  triggerRoot?.unmount()
  triggerRoot = null
  lastMatch = {}
}

function findToolbarDivider(parent: HTMLElement): HTMLElement | null {
  return (
    Array.from(parent.children).find((el) => {
      if (!(el instanceof HTMLElement)) return false
      if (el.id === DIVIDER_ID || el.id === TRIGGER_ID || el.id === WRAP_ID) return false
      if (el.matches('button, a, input, select')) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.width <= 8 && r.height >= 8 && r.height <= 32
    }) as HTMLElement | undefined ?? null
  )
}

function placeLeetCodeDivider(parent: HTMLElement, before: Element | null) {
  const sample = findToolbarDivider(parent)
  let divider = document.getElementById(DIVIDER_ID)
  if (!divider) {
    divider = sample ? (sample.cloneNode(true) as HTMLElement) : document.createElement('div')
    divider.id = DIVIDER_ID
    if (!sample) {
      Object.assign(divider.style, {
        width: '1px',
        height: '14px',
        margin: '0 6px 0 0',
        background: 'rgb(255 255 255 / 0.14)',
        alignSelf: 'center',
        flexShrink: '0',
      })
    }
  }
  if (divider.nextElementSibling !== before || divider.parentElement !== parent) {
    if (before) parent.insertBefore(divider, before)
    else parent.appendChild(divider)
  }
}

function placeTrigger(anchor: Anchor | null) {
  const wrap = triggerWrap()
  if (!anchor) {
    document.getElementById(DIVIDER_ID)?.remove()
    wrap.dataset.fallback = '1'
    wrap.style.position = ''
    if (wrap.parentElement !== document.documentElement) {
      document.documentElement.appendChild(wrap)
    }
    renderTrigger(wrap, {})
    return
  }
  wrap.dataset.fallback = '0'
  wrap.style.position = ''
  wrap.style.top = ''
  wrap.style.right = ''
  wrap.style.zIndex = ''
  const alreadyPlaced =
    wrap.parentElement === anchor.parent &&
    (wrap.nextElementSibling === anchor.before || wrap.nextElementSibling?.id === DIVIDER_ID)
  if (!alreadyPlaced) {
    if (anchor.before) anchor.parent.insertBefore(wrap, anchor.before)
    else anchor.parent.appendChild(wrap)
  }
  if (isLeetCode()) placeLeetCodeDivider(anchor.parent, anchor.before)
  else document.getElementById(DIVIDER_ID)?.remove()
  renderTrigger(wrap, matchFromSibling(anchor.sibling))
}

function applyDock(host: HTMLElement, dock: 'top' | 'bottom') {
  host.setAttribute('data-dock', dock)
  if (dock === 'bottom') {
    host.style.top = 'auto'
    host.style.bottom = '14px'
  } else {
    host.style.bottom = 'auto'
    host.style.top = '14px'
  }
}

function createIslandHost(): HTMLElement {
  const existing = document.getElementById(HOST_ID)
  if (existing) return existing

  const dock: 'top' | 'bottom' = 'bottom'
  const host = document.createElement('div')
  host.id = HOST_ID
  host.dataset.visible = '1'
  Object.assign(host.style, {
    position: 'fixed',
    left: '50%',
    transform: 'translateX(-50%)',
    zIndex: ISLAND_Z,
    isolation: 'isolate',
    width: `${COLLAPSED.width}px`,
    height: `${COLLAPSED.height}px`,
    background: 'transparent',
    pointerEvents: 'none',
    display: 'block',
    overflow: 'visible',
  })
  applyDock(host, dock)

  const frame = document.createElement('iframe')
  frame.allow = 'microphone; autoplay'
  frame.setAttribute('allowtransparency', 'true')
  frame.setAttribute('frameborder', '0')
  frame.src = `${chrome.runtime.getURL('island.html')}?dock=${dock}`
  Object.assign(frame.style, {
    width: '100%',
    height: '100%',
    border: '0',
    background: 'transparent',
    backgroundColor: 'transparent',
    colorScheme: 'light dark',
    pointerEvents: 'auto',
    overflow: 'visible',
  })
  host.appendChild(frame)
  document.documentElement.appendChild(host)
  playHostMotion(host, 'appearing')

  window.addEventListener('message', (event: MessageEvent<IslandMsg>) => {
    if (event.source !== frame.contentWindow) return
    const msg = event.data
    if (msg?.type !== 'hackableai-island') return
    if (msg.hide) {
      hideIsland()
      return
    }
    if (msg.dock && host.getAttribute('data-dock') !== msg.dock) applyDock(host, msg.dock)
    if (msg.width) host.style.width = `${msg.width}px`
    if (msg.height) host.style.height = `${msg.height}px`
  })

  return host
}

function closeIslandMenu() {
  const host = document.getElementById(HOST_ID)
  const frame = host?.querySelector('iframe')
  try {
    frame?.contentWindow?.postMessage({ type: 'hackableai-island', closeMenu: true }, '*')
  } catch {
    /* iframe already gone */
  }
}

function teardown() {
  hideIsland()
  unmountTrigger()
  document.getElementById(WRAP_ID)?.remove()
  document.getElementById(TRIGGER_ID)?.remove()
  document.getElementById(DIVIDER_ID)?.remove()
}

function ensureTrigger() {
  if (!onProblemPage()) {
    teardown()
    return
  }
  injectTriggerStyle()
  placeTrigger(isLeetCode() ? findLeetCodeAnchor() : findHackerRankAnchor())
  const host = document.getElementById(HOST_ID)
  if (host && host.dataset.visible === '1') raiseIsland(host)
}

function scheduleEnsure() {
  if (ensureTimer) return
  ensureTimer = window.setTimeout(() => {
    ensureTimer = 0
    const href = location.href
    if (href !== lastHref) {
      lastHref = href
      if (!onProblemPage()) {
        teardown()
        return
      }
    }
    ensureTrigger()
  }, 200)
}

function hookHistory() {
  const wrap =
    (fn: typeof history.pushState) =>
    function (this: History, ...args: Parameters<typeof history.pushState>) {
      const ret = fn.apply(this, args)
      scheduleEnsure()
      return ret
    }
  history.pushState = wrap(history.pushState)
  history.replaceState = wrap(history.replaceState)
  window.addEventListener('hashchange', scheduleEnsure)
}

export function injectMentorIsland() {
  lastHref = location.href
  ensureTrigger()
  if (islandHooked) return
  islandHooked = true
  hookTriggerInput()
  hookHistory()
  chrome.runtime.onMessage.addListener((message: { type?: string }) => {
    if (message?.type === SHOW_ISLAND && onProblemPage() && !islandVisible()) showIsland()
  })
  const mo = new MutationObserver(() => scheduleEnsure())
  mo.observe(document.documentElement, { childList: true, subtree: true })
  window.addEventListener('popstate', scheduleEnsure)
  document.addEventListener(
    'mousedown',
    (event) => {
      if (eventOnTrigger(event)) return
      const host = document.getElementById(HOST_ID)
      if (!host || host.dataset.visible !== '1') return
      if (event.target instanceof Node && host.contains(event.target)) return
      closeIslandMenu()
    },
    true,
  )
  let ticks = 0
  const kick = window.setInterval(() => {
    ensureTrigger()
    if (++ticks >= 20) window.clearInterval(kick)
  }, 400)
}
