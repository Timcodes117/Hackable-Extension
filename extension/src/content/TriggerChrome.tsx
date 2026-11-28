import { BorderBeam } from 'border-beam'
import type { CSSProperties } from 'react'

export type TriggerMatch = {
  fontFamily?: string
  fontSize?: string
  lineHeight?: string
  height?: string
  paddingTop?: string
  paddingBottom?: string
}

type Props = {
  triggerId: string
  site: 'leetcode' | 'hackerrank'
  open: boolean
  fallback?: boolean
  match?: TriggerMatch
}

export function TriggerChrome({ triggerId, site, open, fallback, match }: Props) {
  const style: CSSProperties | undefined =
    site === 'leetcode'
      ? {
          fontFamily: match?.fontFamily,
          fontSize: match?.fontSize,
          lineHeight: match?.lineHeight,
          height: match?.height,
          paddingTop: match?.paddingTop,
          paddingBottom: match?.paddingBottom,
          border: 0,
          boxShadow: 'none',
          background: 'transparent',
          borderRadius: 0,
        }
      : { fontFamily: match?.fontFamily }

  const inner = (
    <div
      id={triggerId}
      role="button"
      tabIndex={0}
      aria-label="Try Hackable"
      aria-pressed={open}
      title={open ? 'Hide Try Hackable' : 'Try Hackable'}
      data-site={site}
      data-fallback={fallback ? '1' : '0'}
      className={open ? 'is-open' : undefined}
      style={style}
    >
      <img
        className="hackableai-orb"
        src={chrome.runtime.getURL('hackable-icon-white-new.svg')}
        alt=""
        aria-hidden="true"
      />
      <span>Try Hackable</span>
    </div>
  )

  if (site !== 'hackerrank') return inner

  return (
    <BorderBeam
      size="sm"
      colorVariant="colorful"
      theme="light"
      borderRadius={999}
      strength={0.82}
      duration={2.4}
      style={{ display: 'inline-flex', alignSelf: 'center', verticalAlign: 'middle' }}
    >
      {inner}
    </BorderBeam>
  )
}
