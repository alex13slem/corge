import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { resolveCliCommand } from '../src/cli/builder'

describe('resolveCliCommand', () => {
  test('resolves npm and npx to bundled JS entrypoints on win32', () => {
    const root = mkdtempSync(join(tmpdir(), 'corge-cli-win32-'))
    try {
      const binDir = join(root, 'node_modules', 'npm', 'bin')
      mkdirSync(binDir, { recursive: true })
      const npmCli = join(binDir, 'npm-cli.js')
      const npxCli = join(binDir, 'npx-cli.js')
      writeFileSync(npmCli, '')
      writeFileSync(npxCli, '')
      const fakeNode = join(root, 'node.exe')

      assert.deepEqual(resolveCliCommand('npm', ['install'], 'win32', fakeNode), {
        command: fakeNode,
        args: [npmCli, 'install']
      })
      assert.deepEqual(resolveCliCommand('npx', ['tsc', '--noEmit'], 'win32', fakeNode), {
        command: fakeNode,
        args: [npxCli, 'tsc', '--noEmit']
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('falls back to bare command when bundled script and PATH shim are missing on win32', () => {
    const root = mkdtempSync(join(tmpdir(), 'corge-cli-missing-'))
    try {
      const fakeNode = join(root, 'node.exe')
      assert.deepEqual(resolveCliCommand('npx', ['tsc', '--noEmit'], 'win32', fakeNode, {}), {
        command: 'npx',
        args: ['tsc', '--noEmit']
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('resolves npm_execpath and PATH .cmd shims on win32 while leaving .exe binaries unwrapped', () => {
    const root = mkdtempSync(join(tmpdir(), 'corge-cli-shims-'))
    try {
      const fakeNode = join(root, 'node.exe')
      const customNpmJs = join(root, 'custom-npm-cli.js')
      const pnpmCmd = join(root, 'pnpm.cmd')
      const gitExe = join(root, 'git.exe')
      const gitCmd = join(root, 'git.cmd')
      writeFileSync(customNpmJs, '')
      writeFileSync(pnpmCmd, '')
      writeFileSync(gitExe, '')
      writeFileSync(gitCmd, '')

      assert.deepEqual(
        resolveCliCommand('npm', ['install'], 'win32', fakeNode, { npm_execpath: customNpmJs }),
        { command: fakeNode, args: [customNpmJs, 'install'] }
      )
      assert.deepEqual(
        resolveCliCommand('pnpm', ['test'], 'win32', fakeNode, { PATH: root, ComSpec: 'C:\\Windows\\System32\\cmd.exe' }),
        { command: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', pnpmCmd, 'test'] }
      )
      assert.deepEqual(
        resolveCliCommand('git', ['status'], 'win32', fakeNode, { PATH: root }),
        { command: 'git', args: ['status'] }
      )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('leaves npm and npx unchanged on POSIX platforms', () => {
    assert.deepEqual(resolveCliCommand('npm', ['install'], 'linux', '/usr/bin/node'), {
      command: 'npm',
      args: ['install']
    })
    assert.deepEqual(resolveCliCommand('npx', ['tsc', '--noEmit'], 'darwin', '/opt/node'), {
      command: 'npx',
      args: ['tsc', '--noEmit']
    })
  })

  test('leaves non-npm commands unchanged on all platforms', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      assert.deepEqual(resolveCliCommand('git', ['status'], platform, 'C:\\node\\node.exe'), {
        command: 'git',
        args: ['status']
      })
    }
  })
})
