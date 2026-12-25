// Calls a LeetCode function with JSON arguments from stdin.
const fs = require('fs')
const path = require('path')
const vm = require('vm')

const folder = process.argv[2] ?? '.'
const meta = JSON.parse(fs.readFileSync(path.join(folder, 'meta.json'), 'utf8'))
const source = fs.readFileSync(path.join(folder, 'solution.js'), 'utf8')

function ListNode(val, next) {
  this.val = val === undefined ? 0 : val
  this.next = next === undefined ? null : next
}
function TreeNode(val, left, right) {
  this.val = val === undefined ? 0 : val
  this.left = left === undefined ? null : left
  this.right = right === undefined ? null : right
}
Object.assign(globalThis, { ListNode, TreeNode, require })

function element(kind) {
  if (kind.endsWith('[]')) return kind.slice(0, -2)
  const m = /^list<(.+)>$/.exec(kind)
  return m ? m[1] : null
}

function decode(value, kind) {
  if (kind === 'ListNode') return (value ?? []).reduceRight((next, v) => new ListNode(v, next), null)
  if (kind === 'TreeNode') {
    if (!value || !value.length) return null
    const root = new TreeNode(value[0])
    const queue = [root]
    for (let i = 1, q = 0; q < queue.length && i < value.length; q++) {
      for (const side of ['left', 'right']) {
        if (i < value.length && value[i] !== null) {
          queue[q][side] = new TreeNode(value[i])
          queue.push(queue[q][side])
        }
        i++
      }
    }
    return root
  }
  const inner = element(kind)
  return inner && value !== null ? value.map((v) => decode(v, inner)) : value
}

function encode(value, kind) {
  if (kind === 'ListNode') {
    const out = []
    for (let n = value; n; n = n.next) {
      out.push(n.val)
      if (out.length > 100000) throw new Error('The returned linked list has a cycle')
    }
    return out
  }
  if (kind === 'TreeNode') {
    const out = []
    const queue = [value]
    for (let q = 0; q < queue.length; q++) {
      const node = queue[q]
      out.push(node ? node.val : null)
      if (out.length > 100000) throw new Error('The returned tree has a cycle')
      if (node) queue.push(node.left, node.right)
    }
    while (out.length && out[out.length - 1] === null) out.pop()
    return out
  }
  const inner = element(kind)
  if (inner && Array.isArray(value)) return value.map((v) => encode(v, inner))
  // JSON has no NaN or Infinity and would turn them into null.
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  return value === undefined ? null : value
}

try {
  const args = JSON.parse(fs.readFileSync(0, 'utf8')).map((v, i) => decode(v, meta.params[i]))
  vm.runInThisContext(source, { filename: 'solution.js' })
  // Runs in the same script scope, so it also sees `const f = …`.
  const fn = vm.runInThisContext(
    `typeof ${meta.name} === 'function' ? ${meta.name} : (...a) => new Solution().${meta.name}(...a)`,
  )
  const result = fn(...args)
  const i = meta.output_param ?? 0
  const encoded = meta.returns === 'void' ? encode(args[i], meta.params[i]) : encode(result, meta.returns)
  // The sandbox names a file; OnlineCompiler.io returns what is left in OUTPUT_DIR.
  fs.writeFileSync(process.env.RESULT_PATH ?? path.join(process.env.OUTPUT_DIR, 'answer.txt'), JSON.stringify(encoded))
} catch (err) {
  // Only the message and the student's own frames.
  const lines = String((err && err.stack) || err).split('\n')
  const kept = lines.filter((l) => !/^\s+at /.test(l) || l.includes('solution.js'))
  process.stderr.write(kept.slice(0, 12).join('\n') + '\n')
  process.exitCode = 1
}
