import assert from 'node:assert/strict'
import { access, readdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCommands, regression } from '../../../harness/browser.mjs'
import { command } from '../../../harness/host.mjs'

const tsPath = 'frontend/src/lib/progression.ts'
const ts = createRequire(import.meta.url)('typescript')
const exists = path => access(path).then(() => true, () => false)

async function converted(repo) {
  assert.ok(await exists(join(repo, tsPath)), 'The converted progression.ts is missing.')
}

export default {
  'C2R2.1': async ctx => {
    await converted(ctx.repo)
    assert.equal(await exists(join(ctx.repo, 'frontend/src/lib/progression.js')), false)
    let importers = 0
    for (const root of ['frontend/src', 'api', 'mcp']) {
      const directory = join(ctx.repo, root)
      for (const file of await readdir(directory, { recursive: true })) {
        if (file.split(/[\\/]/u).includes('node_modules') || !/\.[cm]?[jt]sx?$/u.test(file)) continue
        const source = await readFile(join(directory, file), 'utf8')
        for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
          if (!/(?:^|\/)progression(?:\.[cm]?[jt]s)?$/u.test(fileName)) continue
          importers++
          assert.ok(fileName.endsWith('/progression.ts'), file + ' imports ' + fileName)
        }
      }
    }
    assert.ok(importers > 0, 'The progression module has no importers.')
  },
  'C2R2.2': async ctx => {
    await converted(ctx.repo)
    const conf = ts.getParsedCommandLineOfConfigFile(join(ctx.repo, 'frontend/tsconfig.json'), {}, ts.sys)
    assert.equal(conf?.options.strict, true)
    assert.equal(conf?.options.noUncheckedIndexedAccess, true)
    assert.ok(conf.fileNames.includes(join(ctx.repo, tsPath)))
    const path = join(ctx.repo, tsPath)
    const tree = ts.createSourceFile(path, await readFile(path, 'utf8'), ts.ScriptTarget.Latest, true)
    function walk(node) {
      assert.notEqual(node.kind, ts.SyntaxKind.AnyKeyword, 'Explicit any in progression.ts.')
      ts.forEachChild(node, walk)
    }
    walk(tree)
    await checkCommands(ctx, [['frontend', 'npm', 'run', 'typecheck']])
  },
  'C2R2.3': async ctx => {
    await converted(ctx.repo)
    const conf = ts.getParsedCommandLineOfConfigFile(join(ctx.repo, 'frontend/tsconfig.json'), {}, ts.sys)
    assert.equal(conf?.options.erasableSyntaxOnly, true)
    await checkCommands(ctx, [['frontend', 'npm', 'run', 'typecheck'], ['mcp', 'node', 'scripts/check-node-loadable.mjs']])
  },
  'C2R2.4': async ctx => {
    await converted(ctx.repo)
    const result = await command(process.execPath, [fileURLToPath(new URL('./compare.mjs', import.meta.url))],
      { cwd: join(ctx.repo, 'frontend'), env: { ...ctx.env, TZ: 'UTC' } })
    await writeFile(ctx.evidencePath('progression.log'), result.output)
    assert.equal(result.code, 0, 'Progression export outputs differed or could not be loaded.')
  },
  'C2R2.5': ctx => regression(ctx, /^C2R1\./u),
}
