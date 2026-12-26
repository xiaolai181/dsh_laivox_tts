import { build } from 'esbuild'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import manifest from '../package.json' with { type: 'json' }
import { loadSamplePack } from '../src/host/samples.mjs'

const rootDir = fileURLToPath(new URL('..', import.meta.url))
const output = new URL('../lib/', import.meta.url)
const previews = new URL('../assets/voice-previews/', import.meta.url)
const catalog = JSON.parse((await readFile(new URL('manifest.json', previews), 'utf8')).replace(/^\uFEFF/u, ''))
if (!catalog.voices.length || new Set(catalog.voices.map(voice => voice.id)).size !== catalog.voices.length) throw new Error('Invalid voice preview catalog')
for (const { file, sha256 } of catalog.voices) {
  if (!/^[a-z0-9_]+\.wav$/u.test(file)) throw new Error('Invalid voice preview path')
  const data = await readFile(new URL(file, previews))
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error('Invalid voice preview checksum: ' + file)
}
const samplesManifest = new URL('../assets/samples/manifest.json', import.meta.url)
if (existsSync(samplesManifest)) {
  await loadSamplePack(fileURLToPath(new URL('../assets/samples/', import.meta.url)))
}
await mkdir(output, { recursive: true })
await writeFile(new URL('index.mjs', output), "export { apply, inject, name } from '../src/host/index.mjs'\n")
const result = await build({
  entryPoints: ['src/client/index.jsx'],
  platform: 'browser',
  format: 'cjs',
  loader: { '.css': 'text' },
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime'],
  bundle: true,
  write: false,
})
await writeFile(new URL('client.js', output),
  'window.__ModuleLoader__.load({ id: ' + JSON.stringify(manifest.name) +
  ', factory: (require) => { const module = { exports: {} };\n' +
  result.outputFiles[0].text + '\nreturn module.exports; } });\n')

// Verify every host and worker ESM entrypoint links cleanly with no broken
// relative imports or missing named/default exports.
function collectHostLinkEntries(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      collectHostLinkEntries(full, out)
      continue
    }
    const rel = full.slice(rootDir.length).replace(/^[\\/]+/u, '').replace(/\\/gu, '/')
    if (rel === 'src/host/index.mjs' || /^src\/host\/(?:.+\/)?[^/]*worker\.mjs$/u.test(rel)) {
      out.push(full)
    }
  }
  return out
}
const hostEntries = collectHostLinkEntries(join(rootDir, 'src', 'host'))
if (hostEntries.length < 7) throw new Error('Host link check found too few entrypoints: ' + hostEntries.length)
await build({
  entryPoints: hostEntries,
  absWorkingDir: rootDir,
  bundle: true,
  write: false,
  outdir: 'out',
  platform: 'node',
  format: 'esm',
  packages: 'external',
  logLevel: 'warning',
})

// The Edge client (msedge-tts with axios, ws and the rest) bundled into one
// file. msedge-tts declares an install script, and DSH's pnpm refuses to run
// it, which fails the whole plugin install; shipped bundled, the package has
// no such dependency. The bundled packages' license texts go alongside.
const vendor = new URL('vendor/', output)
await mkdir(vendor, { recursive: true })
const edge = await build({
  stdin: { contents: "module.exports = require('msedge-tts')", resolveDir: fileURLToPath(new URL('..', import.meta.url)), sourcefile: 'msedge-tts-entry.cjs' },
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  bundle: true,
  outfile: fileURLToPath(new URL('msedge-tts.cjs', vendor)),
  // ws loads these optional native helpers inside try/catch.
  external: ['bufferutil', 'utf-8-validate'],
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
})
await writeFile(new URL('msedge-tts.licenses.txt', vendor), await bundledLicenses(edge.metafile))

async function bundledLicenses(metafile) {
  const roots = new Set()
  for (const input of Object.keys(metafile.inputs)) {
    const at = input.lastIndexOf('node_modules/')
    if (at < 0) continue
    const rest = input.slice(at + 'node_modules/'.length).split('/')
    roots.add(input.slice(0, at) + 'node_modules/' + rest.slice(0, rest[0].startsWith('@') ? 2 : 1).join('/'))
  }
  const sections = []
  for (const root of [...roots].sort()) {
    const info = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const names = await readdir(root)
    const licenseFile = names.find(name => /^(?:license|licence|copying)(?:\.|$)/iu.test(name))
    let text = ''
    if (licenseFile) text = (await readFile(join(root, licenseFile), 'utf8')).trim()
    else {
      const readmeName = names.find(name => /^readme(?:\.md|\.txt)?$/iu.test(name))
      const readme = readmeName ? await readFile(join(root, readmeName), 'utf8') : ''
      const start = readme.search(/^(?:#{1,3}\s+)?licen[cs]e\s*$/imu)
      if (start >= 0) {
        const rest = readme.slice(start)
        const next = rest.slice(1).search(/^#{1,3}\s+\S/mu)
        const section = (next >= 0 ? rest.slice(0, next + 1) : rest).trim()
        if (/copyright/iu.test(section)) text = section
      }
    }
    if (!text) throw new Error('THIRD_PARTY_NOTICES: no license text for ' + info.name)
    sections.push(info.name + '@' + info.version + ' — ' + (info.license ?? 'see text') + '\n\n' + text)
  }
  return 'Third-party packages bundled into msedge-tts.cjs\n\n' + sections.join('\n\n' + '-'.repeat(72) + '\n\n') + '\n'
}

const rulesUrl = new URL('./release/rules.mjs', import.meta.url)
if (existsSync(rulesUrl)) {
  const { cleanComments, CODE_FILE, isExcluded, isTextFile, releaseManifest, releaseReadme, scanText } = await import(rulesUrl)

  async function scanBuildOutputs(dir, prefix = 'lib') {
    const issues = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix + '/' + entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'vendor') continue
        issues.push(...await scanBuildOutputs(full, rel))
        continue
      }
      if (!/\.(?:js|mjs)$/u.test(entry.name)) continue
      const hits = scanText(await readFile(full, 'utf8'), rel)
      issues.push(...hits.filter(issue => issue.kind === 'user-facing free claim' || issue.kind.startsWith('private prompt') || issue.kind === 'secret'))
    }
    return issues
  }

  function scanSourceTree(dir, prefix = '') {
    const issues = []
    for (const name of readdirSync(dir)) {
      const rel = prefix ? prefix + '/' + name : name
      if (isExcluded(rel) || rel === 'lib' || rel === 'node_modules' || rel.startsWith('.')) continue
      const full = join(dir, name)
      if (statSync(full).isDirectory()) {
        issues.push(...scanSourceTree(full, rel))
        continue
      }
      if (!isTextFile(rel)) continue
      let text = readFileSync(full, 'utf8')
      if (rel === 'README.md' || rel === 'README.en.md') text = releaseReadme(text)
      if (rel === 'assets/voice-previews/manifest.json') text = releaseManifest(text)
      if (CODE_FILE.test(rel)) text = cleanComments(text, rel).text
      issues.push(...scanText(text, rel))
    }
    return issues
  }

  const sourceIssues = scanSourceTree(fileURLToPath(new URL('..', import.meta.url)))
  if (sourceIssues.length) {
    throw new Error(sourceIssues.map(issue => issue.file + ' [' + issue.kind + ']').join('\n'))
  }
  const buildIssues = await scanBuildOutputs(fileURLToPath(output))
  if (buildIssues.length) {
    throw new Error(buildIssues.map(issue => issue.file + ' [' + issue.kind + ']').join('\n'))
  }
}
