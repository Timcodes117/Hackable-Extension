/** Plain Gemini text API, used when Live is down. Replaces the SDK calls in gemini.py. */

import { bytesToBase64 } from './live'

type Part = { text: string } | { inlineData: { data: string; mimeType: string } }
interface Content {
  role: 'user' | 'model'
  parts: Part[]
}

const MAX_TURNS = 20

export class TextFallback {
  private history: Content[] = []

  constructor(
    private readonly apiKey: string,
    private readonly model: string,
  ) {}

  async generate(systemInstruction: string, userText: string, image?: { bytes: Uint8Array; mimeType: string }): Promise<string | null> {
    const parts: Part[] = []
    if (image) parts.push({ inlineData: { data: bytesToBase64(image.bytes), mimeType: image.mimeType } })
    parts.push({ text: userText })
    const turn: Content = { role: 'user', parts }
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        // Images are not kept in history; they are large and one look is enough.
        contents: [...this.history, turn],
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) {
      console.error('generateContent failed', res.status, (await res.text()).slice(0, 300))
      return null
    }
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
    }
    const reply = (data.candidates?.[0]?.content?.parts ?? [])
      .filter((p) => !p.thought)
      .map((p) => p.text ?? '')
      .join('')
      .trim()
    this.history.push({ role: 'user', parts: [{ text: userText }] }, { role: 'model', parts: [{ text: reply }] })
    if (this.history.length > MAX_TURNS * 2) this.history = this.history.slice(-MAX_TURNS * 2)
    return reply
  }
}

/** One JSON answer from the text model, with no chat history. Throws on failure. */
export async function generateJson(apiKey: string, model: string, prompt: string, schema: unknown): Promise<unknown> {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema },
    }),
    signal: AbortSignal.timeout(120_000),
  })
  if (!res.ok) throw new Error(`generateContent failed: ${res.status} ${(await res.text()).slice(0, 300)}`)
  const data = (await res.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
  }
  const text = (data.candidates?.[0]?.content?.parts ?? [])
    .filter((p) => !p.thought)
    .map((p) => p.text ?? '')
    .join('')
  try {
    return JSON.parse(text)
  } catch {
    // Cut off or malformed: let the caller ask again.
    return null
  }
}
