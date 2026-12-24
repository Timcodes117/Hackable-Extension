import { getProblemTabId } from './tabContext'

const MAX_WIDTH = 1280
const JPEG_QUALITY = 0.68

export type PageShot = {
  dataUrl: string
  mimeType: 'image/jpeg'
  base64: string
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not read the screenshot'))
    img.src = src
  })
}

function toJpegDataUrl(dataUrl: string): Promise<string> {
  return loadImage(dataUrl).then((img) => {
    const scale = Math.min(1, MAX_WIDTH / Math.max(img.width, 1))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(img.width * scale))
    canvas.height = Math.max(1, Math.round(img.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('Could not resize the screenshot')
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', JPEG_QUALITY)
  })
}

function parseDataUrl(dataUrl: string): { mimeType: string; base64: string } {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl)
  if (!match) throw new Error('Screenshot was empty')
  return { mimeType: match[1], base64: match[2] }
}

/** JPEG of the bound problem tab. */
export async function captureProblemTab(problemKey?: string | null): Promise<PageShot> {
  const tabId = await getProblemTabId({ problemKey, followActive: false })
  if (tabId == null) throw new Error('Open a problem page first')
  const tab = await chrome.tabs.get(tabId)
  if (tab.windowId == null) throw new Error('Could not find the problem window')
  if (!tab.active) {
    await chrome.tabs.update(tabId, { active: true })
    await new Promise((resolve) => window.setTimeout(resolve, 140))
  }
  const raw = await chrome.tabs
    .captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 72 })
    .catch((err: unknown) => {
      // Chrome allows it only after a click on the toolbar icon in this tab.
      if (!/activeTab/.test(String(err))) throw err
      throw new Error('Click the Hackable icon in the Chrome toolbar once to allow this, then try Share tab again')
    })
  if (!raw) throw new Error('Chrome did not return a screenshot')
  const dataUrl = await toJpegDataUrl(raw)
  const parsed = parseDataUrl(dataUrl)
  return { dataUrl, mimeType: 'image/jpeg', base64: parsed.base64 }
}
