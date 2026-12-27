import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { z } from 'zod'
import { corge } from '../src/index'

const parseMcpBody = async (res: Response): Promise<Record<string, unknown>> => {
  const ct = res.headers.get('content-type') ?? ''
  if (ct.includes('text/event-stream')) {
    const raw = await res.text()
    const dataLine = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('data:'))
    return JSON.parse(dataLine ? dataLine.slice(5).trim() : '{}') as Record<string, unknown>
  }
  return (await res.json()) as Record<string, unknown>
}

let lastRawBody: string | undefined

const buildApp = () =>
  corge.createApp({
    mcpAuthResolver: ({ c, rawBody }) => {
      lastRawBody = rawBody
      const role = c.req.header('x-test-role')
      if (role === 'client') {
        return { kind: 'user', userId: 'client-1', role: 'user', scopes: ['invoices:read'] }
      }
      if (role === 'manager') {
        return { kind: 'user', userId: 'manager-1', role: 'user', scopes: ['invoices:read', 'invoices:decide'] }
      }
      if (role === 'service') {
        return { kind: 'service', userId: '', role: 'user', scopes: ['invoices:read'], metadata: { tenantId: 't-1' } }
      }
      if (role === 'anon-role') {
        return { kind: 'user', userId: 'ghost-1', role: 'anon', scopes: ['invoices:read'] }
      }
      if (role === 'anon-kind') {
        return { kind: 'anon', userId: 'ghost-2', role: 'user', scopes: ['invoices:read'] }
      }
      return null
    },
    routes: corge.define.routes({
      'invoices-list': corge.define.route({
        mode: 'rest',
        method: 'GET',
        path: '/invoices',
        mcp: true,
        scopes: ['invoices:read'],
        description: 'List workspace invoices.',
        handler: ({ userId, callerAuth }) => ({
          userId,
          count: 1,
          kind: callerAuth.kind,
          tenantId: callerAuth.metadata?.tenantId ?? null
        })
      }),
      'invoices-decide': corge.define.route({
        mode: 'rest',
        method: 'POST',
        path: '/invoices/decide',
        mcp: true,
        scopes: ['invoices:decide'],
        description: 'Approve or return an invoice.',
        input: z.object({ invoiceId: z.string() }),
        handler: ({ input, userId }) => ({ invoiceId: input.invoiceId, decidedBy: userId })
      })
    })
  })

const mcpPost = (app: ReturnType<typeof buildApp>['devApp'], body: Record<string, unknown>, role?: string) => {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream'
  }
  if (role) headers['x-test-role'] = role
  return app.fetch(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    })
  )
}

describe('mcpAuthResolver on built-in /api/mcp', () => {
  test('rejects missing, role=anon, and kind=anon callers with 401', async () => {
    const { devApp } = buildApp()
    assert.equal((await mcpPost(devApp, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401)
    assert.equal((await mcpPost(devApp, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'anon-role')).status, 401)
    assert.equal((await mcpPost(devApp, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'anon-kind')).status, 401)
  })

  test('filters tools/list strictly by resolver-supplied scopes', async () => {
    const { devApp } = buildApp()
    const clientRes = await mcpPost(devApp, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'client')
    assert.equal(clientRes.status, 200)
    const clientBody = await parseMcpBody(clientRes)
    const clientNames = ((clientBody.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    assert.ok(clientNames.includes('invoices-list'))
    assert.ok(!clientNames.includes('invoices-decide'))

    const managerRes = await mcpPost(devApp, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'manager')
    assert.equal(managerRes.status, 200)
    const managerBody = await parseMcpBody(managerRes)
    const managerNames = ((managerBody.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    assert.ok(managerNames.includes('invoices-list'))
    assert.ok(managerNames.includes('invoices-decide'))
  })

  test('enforces scopes on tools/call using mcpAuthResolver identity', async () => {
    const { devApp } = buildApp()
    const deniedRes = await mcpPost(
      devApp,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'invoices-decide', arguments: { invoiceId: 'inv-1' } }
      },
      'client'
    )
    const deniedBody = await parseMcpBody(deniedRes)
    const deniedResult = deniedBody.result as { isError?: boolean } | undefined
    assert.ok(deniedResult?.isError === true || Boolean(deniedBody.error))

    const okRes = await mcpPost(
      devApp,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'invoices-decide', arguments: { invoiceId: 'inv-1' } }
      },
      'manager'
    )
    assert.equal(okRes.status, 200)
    const okBody = await parseMcpBody(okRes)
    const text = ((okBody.result as { content: Array<{ text: string }> }).content[0]?.text ?? '')
    assert.ok(text.includes('manager-1'))
  })

  test('supports kind=service with empty userId and forwards callerAuth metadata', async () => {
    const { devApp } = buildApp()
    const listRes = await mcpPost(devApp, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, 'service')
    assert.equal(listRes.status, 200)
    const listBody = await parseMcpBody(listRes)
    const names = ((listBody.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    assert.ok(names.includes('invoices-list'))
    assert.ok(!names.includes('invoices-decide'))
    assert.ok(!names.includes('corge_execute'))

    const callRes = await mcpPost(
      devApp,
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'invoices-list', arguments: {} } },
      'service'
    )
    assert.equal(callRes.status, 200)
    assert.equal(JSON.parse(lastRawBody ?? '{}').method, 'tools/call')
    const callBody = await parseMcpBody(callRes)
    const text = ((callBody.result as { content: Array<{ text: string }> }).content[0]?.text ?? '')
    assert.deepEqual(JSON.parse(text), { userId: '', count: 1, kind: 'service', tenantId: 't-1' })
  })
})
