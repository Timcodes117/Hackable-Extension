import { saveSessionGeminiKey } from './sessionKey'

export type SkillLevel = 'beginner' | 'intermediate' | 'advanced'

export type SpokenLangId = 'en' | 'es' | 'hi' | 'pt' | 'fr' | 'zh' | 'ja' | 'ko'

export type UserProfile = {
  name: string
  setupComplete: boolean
  micGranted: boolean
  completedAt?: string
  /** Spoken languages they may code-switch into (max 2). English is always on. */
  spokenLanguages: SpokenLangId[]
  skillLevel: SkillLevel | null
  skills: string[]
  googleUid?: string
  googleEmail?: string
}

/** What the mentor session may see — never includes the API key. */
export type LearnerProfile = {
  name: string
  spokenLanguages: SpokenLangId[]
  skillLevel: SkillLevel | null
  skills: string[]
}

export const MAX_SPOKEN_LANGUAGES = 2
export const MAX_SKILLS = 6

/** Top Gemini Live languages by reach. `bcp47` is for transcription hints later. */
export const SPOKEN_LANGUAGES: { id: SpokenLangId; label: string; bcp47: string }[] = [
  { id: 'en', label: 'English', bcp47: 'en-US' },
  { id: 'es', label: 'Spanish', bcp47: 'es-US' },
  { id: 'hi', label: 'Hindi', bcp47: 'hi-IN' },
  { id: 'pt', label: 'Portuguese', bcp47: 'pt-BR' },
  { id: 'fr', label: 'French', bcp47: 'fr-FR' },
  { id: 'zh', label: 'Mandarin', bcp47: 'zh-CN' },
  { id: 'ja', label: 'Japanese', bcp47: 'ja-JP' },
  { id: 'ko', label: 'Korean', bcp47: 'ko-KR' },
]

export const SKILL_LEVELS: { id: SkillLevel; label: string; hint: string }[] = [
  { id: 'beginner', label: 'Beginner', hint: 'I still need the problem walked through' },
  { id: 'intermediate', label: 'Intermediate', hint: 'I can start; I get stuck on the trick' },
  { id: 'advanced', label: 'Advanced', hint: 'Keep it terse — contest pace' },
]

export const SKILL_GROUPS: { label: string; options: string[] }[] = [
  {
    label: 'Domains',
    options: ['Web', 'Frontend', 'Backend', 'Data', 'Mobile', 'Systems'],
  },
  {
    label: 'Languages',
    options: ['Python', 'JavaScript', 'Java', 'C++', 'SQL'],
  },
]

/**
 * Replace with a YouTube embed URL, e.g. https://www.youtube.com/embed/xxxx
 * Empty string keeps the designed poster until you add a video.
 */
export const API_KEY_VIDEO_URL = ''

const KEY = 'userProfile'

function asSpoken(value: unknown): SpokenLangId[] {
  const ids = new Set(SPOKEN_LANGUAGES.map((l) => l.id))
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is SpokenLangId => ids.has(id as SpokenLangId)))].slice(
    0,
    MAX_SPOKEN_LANGUAGES,
  )
}

export function learnerFromProfile(p: UserProfile | null): LearnerProfile | null {
  if (!p) return null
  return {
    name: (p.name || '').trim(),
    spokenLanguages: p.spokenLanguages ?? [],
    skillLevel: p.skillLevel ?? null,
    skills: Array.isArray(p.skills) ? p.skills.slice(0, MAX_SKILLS) : [],
  }
}

export async function loadProfile(): Promise<UserProfile | null> {
  const data = await chrome.storage.local.get(KEY)
  const raw = data[KEY]
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Partial<UserProfile> & { geminiApiKey?: string }
  const profile: UserProfile = {
    name: typeof o.name === 'string' ? o.name : '',
    setupComplete: Boolean(o.setupComplete),
    micGranted: Boolean(o.micGranted),
    completedAt: typeof o.completedAt === 'string' ? o.completedAt : undefined,
    spokenLanguages: asSpoken(o.spokenLanguages),
    skillLevel:
      o.skillLevel === 'beginner' || o.skillLevel === 'intermediate' || o.skillLevel === 'advanced'
        ? o.skillLevel
        : null,
    skills: Array.isArray(o.skills) ? o.skills.map(String).slice(0, MAX_SKILLS) : [],
    googleUid: typeof o.googleUid === 'string' ? o.googleUid : undefined,
    googleEmail: typeof o.googleEmail === 'string' ? o.googleEmail : undefined,
  }
  if (typeof o.geminiApiKey === 'string' && o.geminiApiKey.trim()) {
    await saveSessionGeminiKey(o.geminiApiKey)
    await chrome.storage.local.set({ [KEY]: profile })
  }
  return profile
}

export async function saveProfile(profile: UserProfile): Promise<void> {
  await chrome.storage.local.set({ [KEY]: profile })
}

export async function isSetupComplete(): Promise<boolean> {
  const p = await loadProfile()
  return Boolean(p?.setupComplete && p.name?.trim() && p.googleUid)
}
