import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build, type Plugin } from 'esbuild'
import { corgeAliasPlugin } from '../src/cli/builder'
import { initConsumerProject } from '../src/cli/init'

const virtualDevEntry = (cwd: string): Plugin => ({
  name: 'test-dev-entry',
  setup(b) {
    b.onResolve({ filter: /^virtual:test-dev-entry$/ }, () => ({
      path: 'virtual:test-dev-entry',
      namespace: 'test-dev'
    }))
    b.onLoad({ filter: /^virtual:test-dev-entry$/, namespace: 'test-dev' }, () => ({
      contents: "import { serve } from '@hono/node-server'\nconsole.log(typeof serve)",
      loader: 'ts',
      resolveDir: cwd
    }))
  }
})

const bundleWithAlias = async (cwd: string): Promise<string> => {
  const res = await build({
    absWorkingDir: cwd,
    entryPoints: ['virtual:test-dev-entry'],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    packages: 'external',
    write: false,
    plugins: [virtualDevEntry(cwd), corgeAliasPlugin(cwd)]
  })
  return res.outputFiles[0]?.text ?? ''
}

describe('corgeAliasPlugin transitive dependency resolution', () => {
  test('rewrites @hono/node-server to a real file:// URL when absent from consumer cwd (pnpm isolation)', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'corge-alias-isolated-'))
    try {
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'tmp-consumer', type: 'module' }))
      const out = await bundleWithAlias(cwd)
      const match = /from\s+"(file:\/\/[^"]+)"/.exec(out)
      assert.ok(match?.[1], `Expected file:// import in output, got:\n${out}`)
      const resolvedPath = fileURLToPath(match[1])
      assert.ok(existsSync(resolvedPath), `Expected resolved file to exist: ${resolvedPath}`)
      assert.ok(resolvedPath.includes('node-server'), `Expected path to target @hono/node-server: ${resolvedPath}`)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('keeps bare specifier when consumer cwd provides its own @hono/node-server', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'corge-alias-local-'))
    try {
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'tmp-consumer', type: 'module' }))
      const pkgDir = join(cwd, 'node_modules', '@hono', 'node-server')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(
        join(pkgDir, 'package.json'),
        JSON.stringify({ name: '@hono/node-server', type: 'module', main: 'index.js' })
      )
      writeFileSync(join(pkgDir, 'index.js'), 'export const serve = () => {}\n')
      const out = await bundleWithAlias(cwd)
      assert.match(out, /from\s+"@hono\/node-server"/)
      assert.doesNotMatch(out, /from\s+"file:\/\//)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('initConsumerProject scaffolds AGENTS.md without overwriting an existing one', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'corge-init-agents-'))
    try {
      initConsumerProject(cwd)
      const agentsPath = join(cwd, 'AGENTS.md')
      assert.ok(existsSync(agentsPath))
      const created = readFileSync(agentsPath, 'utf8')
      assert.ok(created.includes('corge dev'))
      assert.ok(created.includes('docs/SPEC.md'))

      writeFileSync(agentsPath, '# Custom\n', 'utf8')
      initConsumerProject(cwd)
      assert.equal(readFileSync(agentsPath, 'utf8'), '# Custom\n')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
