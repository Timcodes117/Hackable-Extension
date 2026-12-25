// Copies runner/drivers/* into src/runner/drivers.ts, so the Worker can send them
// to OnlineCompiler.io. Run `npm run drivers` after changing a driver.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'

const dir = new URL('./drivers/', import.meta.url)
const out = new URL('../src/runner/drivers.ts', import.meta.url)

export function bundle() {
  const files = readdirSync(dir).sort().map((name) => [name, readFileSync(new URL(name, dir), 'utf8').replaceAll('\r\n', '\n')])
  return `// Generated from runner/drivers by \`npm run drivers\`. Do not edit.\nexport const DRIVERS = ${JSON.stringify(Object.fromEntries(files), null, 2)}\n`
}

if (process.argv.includes('--write')) writeFileSync(out, bundle())
