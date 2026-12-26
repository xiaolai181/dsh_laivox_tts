import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SOURCE_FILE = /\.(?:mjs|js|jsx)$/u
const PLAYWRIGHT_MIXED_SCRIPTS = new Set([
  'scripts/check-workbench.mjs',
  'scripts/check-dsh-web.mjs',
])

// Standard Node 24 runtime globals allowed in host, domain, and Node scripts.
// Browser-only Window globals (window, document, status, name, event, location,
// origin, parent, open, close, find, etc.) are intentionally excluded here.
const NODE_24_GLOBALS = new Set([
  'Buffer', 'process', 'global', 'globalThis', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask',
  'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'Blob', 'File', 'FormData',
  'fetch', 'Request', 'Response', 'Headers', 'AbortController', 'AbortSignal',
  'ReadableStream', 'WritableStream', 'TransformStream', 'ByteLengthQueuingStrategy', 'CountQueuingStrategy',
  'CompressionStream', 'DecompressionStream',
  'EventTarget', 'Event', 'CustomEvent', 'MessageChannel', 'MessagePort', 'MessageEvent', 'BroadcastChannel',
  'crypto', 'Crypto', 'SubtleCrypto', 'performance', 'Performance', 'structuredClone', 'atob', 'btoa',
  'WebSocket', 'DOMException', 'navigator',
])

// High-signal runtime crash diagnostics only (syntax, undefined free variables,
// missing named/default exports, broken relative/undeclared imports, TDZ/redeclare,
// and browser code referencing Node globals).
const DIAGNOSTIC_CODES = new Set([
  1005, // syntax error (expected token)
  1109, // syntax error (expression expected)
  2300, // duplicate identifier
  2304, // cannot find name (no-undef)
  2305, // module has no exported member
  2307, // cannot find module
  2448, // block-scoped variable used before declaration
  2451, // cannot redeclare block-scoped variable
  2552, // cannot find name (typo suggestion)
  2580, // cannot find name (Node global)
  2614, // module has no default/named export
])

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'lib' || name.startsWith('.')) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walkFiles(full, out)
    else if (SOURCE_FILE.test(name)) out.push(full)
  }
  return out
}

function readDeclaredPackages(rootDir) {
  const pkgPath = join(rootDir, 'package.json')
  if (!existsSync(pkgPath)) return new Set()
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  return new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ])
}

function packageRootOf(spec) {
  if (spec.startsWith('@')) return spec.split('/').slice(0, 2).join('/')
  return spec.split('/')[0]
}

function normalizePathKey(filePath) {
  const resolved = resolve(filePath).replace(/\\/gu, '/')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function scanEnvironmentGroup(rootDir, groupFiles, { lib, allowNodeGlobals, allowCss, declaredPackages }) {
  if (!groupFiles.length) return []
  const targetKeys = new Set(groupFiles.map(normalizePathKey))
  const program = ts.createProgram(groupFiles, {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    jsx: ts.JsxEmit.ReactJSX,
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
  })
  const issues = []
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue
    if (!targetKeys.has(normalizePathKey(sf.fileName))) continue
    const rel = relative(rootDir, sf.fileName).replace(/\\/gu, '/')
    const diags = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]
    for (const d of diags) {
      if (!DIAGNOSTIC_CODES.has(d.code)) continue
      const message = ts.flattenDiagnosticMessageText(d.messageText, ' ')
      if (d.code === 2307) {
        const match = message.match(/Cannot find module '([^']+)'/u)
        const spec = match?.[1] ?? ''
        if (allowCss && spec.endsWith('.css')) continue
        if (!spec.startsWith('.') && (spec.startsWith('node:') || isBuiltin(spec) || declaredPackages.has(packageRootOf(spec)))) {
          continue
        }
      }
      if (allowNodeGlobals && (d.code === 2304 || d.code === 2552 || d.code === 2580)) {
        const match = message.match(/Cannot find name '([^']+)'/u)
        if (match && NODE_24_GLOBALS.has(match[1])) continue
      }
      const { line, character } = sf.getLineAndCharacterOfPosition(d.start ?? 0)
      issues.push({ file: rel, line: line + 1, col: character + 1, code: d.code, message })
    }
  }
  return issues
}

export function checkStaticSymbols({
  rootDir = resolve(fileURLToPath(new URL('..', import.meta.url))),
  includeDirs = ['src', 'scripts'],
  files = null,
  declaredPackages = null,
} = {}) {
  const root = resolve(rootDir)
  const allFiles = Array.isArray(files)
    ? files.map(f => resolve(root, f))
    : includeDirs.flatMap(dir => walkFiles(join(root, dir)))
  const pkgs = declaredPackages instanceof Set ? declaredPackages : readDeclaredPackages(root)

  const clientFiles = []
  const mixedFiles = []
  const nodeFiles = []
  for (const full of allFiles) {
    const rel = relative(root, full).replace(/\\/gu, '/')
    if (rel.startsWith('src/client/')) clientFiles.push(full)
    else if (PLAYWRIGHT_MIXED_SCRIPTS.has(rel)) mixedFiles.push(full)
    else nodeFiles.push(full)
  }

  const issues = [
    ...scanEnvironmentGroup(root, nodeFiles, {
      lib: ['lib.es2024.d.ts'],
      allowNodeGlobals: true,
      allowCss: false,
      declaredPackages: pkgs,
    }),
    ...scanEnvironmentGroup(root, clientFiles, {
      lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
      allowNodeGlobals: false,
      allowCss: true,
      declaredPackages: pkgs,
    }),
    ...scanEnvironmentGroup(root, mixedFiles, {
      lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
      allowNodeGlobals: true,
      allowCss: false,
      declaredPackages: pkgs,
    }),
  ]

  issues.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.col - b.col || a.code - b.code)
  return { filesChecked: allFiles.length, issues }
}

const isMain = process.argv[1] && normalizePathKey(process.argv[1]) === normalizePathKey(fileURLToPath(import.meta.url))
if (isMain) {
  const result = checkStaticSymbols()
  if (result.filesChecked === 0) {
    console.error('Static symbol check failed: 0 source files scanned.')
    process.exit(1)
  }
  if (result.issues.length > 0) {
    console.error(`Static symbol check failed with ${result.issues.length} issue(s) across ${result.filesChecked} file(s):`)
    for (const issue of result.issues) {
      console.error(`  ${issue.file}:${issue.line}:${issue.col} [TS${issue.code}] ${issue.message}`)
    }
    process.exit(1)
  }
  console.log(`Static symbol check passed (${result.filesChecked} files, 0 issues).`)
}
