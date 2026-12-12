// Nitro 0.37.1–0.37.2 / Swift importer compatibility. See margelo/nitro#1186 and #1376.
// Patch an isolated generator copy; never change installed packages or generated output.
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const installed = path.dirname(require.resolve('nitrogen/package.json'))
const metadata = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'))
if (!['0.37.1', '0.37.2'].includes(metadata.version)) throw new Error('Revalidate the Swift importer workaround before changing Nitrogen')
const isolated = path.join(root, '.local', `nitrogen-${metadata.version}`)
fs.mkdirSync(isolated, { recursive: true })
fs.copyFileSync(path.join(installed, 'package.json'), path.join(isolated, 'package.json'))
fs.cpSync(path.join(installed, 'lib'), path.join(isolated, 'lib'), { recursive: true })
const generator = path.join(isolated, 'lib', 'syntax', 'c++', 'CppStruct.js')
const original = fs.readFileSync(generator, 'utf8')
const before = 'equatableFunc = `friend bool operator==(const ${typename}& lhs, const ${typename}& rhs) = default;`;'
const after = 'equatableFunc = `#if !defined(DOCUMENT_SCANNER_SWIFT_IMPORT)\nfriend bool operator==(const ${typename}& lhs, const ${typename}& rhs) = default;\n#endif`;'
if (original.split(before).length !== 2) throw new Error('Unexpected Nitrogen equality generator; inspect before regenerating')
fs.writeFileSync(generator, original.replace(before, after))
const writer = path.join(isolated, 'lib', 'writeFile.js')
const writerOriginal = fs.readFileSync(writer, 'utf8')
const writeLine = "await fs.writeFile(filepath, file.content.trim() + '\\n', 'utf8');"
const writePatched = [
  "const nextContent = file.content.trim() + '\\n';",
  "try { if (await fs.readFile(filepath, 'utf8') === nextContent) return filepath; } catch {}",
  "for (let attempt = 0; ; attempt++) {",
  "  try { await fs.writeFile(filepath, nextContent, 'utf8'); break; }",
  "  catch (err) { if (attempt >= 5 || !['UNKNOWN', 'EBUSY', 'EPERM'].includes(err?.code)) throw err; await new Promise((r) => setTimeout(r, 25 * (attempt + 1))); }",
  "}",
].join('\n    ')
if (writerOriginal.includes(writeLine)) fs.writeFileSync(writer, writerOriginal.replace(writeLine, writePatched))
const result = spawnSync(process.execPath, [path.join(isolated, 'lib', 'index.js'), ...process.argv.slice(2)], {
  cwd: root, stdio: 'inherit',
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
