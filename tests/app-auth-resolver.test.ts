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

describe('Unified app-level CorgeAppInit.authResolver & end-to-end callerAuth propagation', () => {
  let resolverCalls = 0
  let lastRawBody: string | undefined
  let lastAmbientRole: string | undefined

  const buildApp = () => {
    process.env.SDK_API_KEY = 'test-app-auth-master-key'
    resolverCalls = 0
    lastRawBody = undefined
    lastAmbientRole = undefined

    return corge.createApp({
      authResolver: ({ c, rawBody, corge: resolverCorge }) => {
        resolverCalls += 1
        lastRawBody = rawBody
        lastAmbientRole = `${resolverCorge.role}:${corge.internals.context.getState()?.role ?? 'none'}`
        const mode = c.req.header('x-test-auth')
        if (mode === 'hard-reject') {
          corge.errors.httpError(401, 'Invalid custom API key', 'INVALID_API_KEY')
        }
        if (mode === 'client') {
          return {
            kind: 'user',
            userId: 'client-1',
            role: 'user',
            scopes: ['invoices:read'],
            metadata: { tenantId: 't-client' }
          }
        }
        if (mode === 'manager') {
          return {
            kind: 'user',
            userId: 'manager-1',
            role: 'user',
            scopes: ['invoices:read', 'invoices:decide'],
            metadata: { tenantId: 't-manager' }
          }
        }
        if (mode === 'service') {
          return {
            kind: 'service',
            userId: '',
            role: 'user',
            provider: 'erp-sync',
            scopes: ['invoices:read'],
            metadata: { tenantId: 't-svc' }
          }
        }
        if (mode === 'service-other') {
          return {
            kind: 'service',
            userId: '',
            role: 'user',
            provider: 'other-svc',
            scopes: ['invoices:read'],
            metadata: { tenantId: 't-other' }
          }
        }
        if (mode === 'whitespace-user') {
          return { kind: 'user', userId: '   ', role: 'user', scopes: ['invoices:read'] }
        }
        if (mode === 'literal-anon-user') {
          return { kind: 'user', userId: 'anon', role: 'user', scopes: ['invoices:read'] }
        }
        if (mode === 'service-admin') {
          return {
            kind: 'service',
            userId: '',
            role: 'admin',
            provider: 'erp-admin',
            scopes: ['*'],
            metadata: { tenantId: 't-admin' }
          }
        }
        if (mode === 'anon-role') {
          return { kind: 'user', userId: 'ghost-1', role: 'anon', scopes: ['invoices:read'] }
        }
        if (mode === 'anon-kind') {
          return { kind: 'anon', userId: 'ghost-2', role: 'user', scopes: ['invoices:read'] }
        }
        if (mode === 'empty-user') {
          return { kind: 'user', userId: '', role: 'user', scopes: ['invoices:read'] }
        }
        return null
      },
      agents: corge.define.agents({
        helper: corge.define.agent({
          name: 'helper',
          auth: 'user',
          systemPrompt: 'Helper agent.'
        }),
        adminOnly: corge.define.agent({
          name: 'adminOnly',
          auth: 'admin',
          systemPrompt: 'Admin agent.'
        })
      }),
      routes: corge.define.routes({
        'invoices-list': corge.define.route({
          mode: 'rest',
          method: 'GET',
          path: '/invoices',
          mcp: true,
          codeMode: true,
          scopes: ['invoices:read'],
          description: 'List workspace invoices.',
          handler: ({ userId, callerAuth }) => ({
            userId,
            kind: callerAuth.kind,
            provider: callerAuth.provider ?? null,
            tenantId: callerAuth.metadata?.tenantId ?? null
          })
        }),
        'invoices-decide': corge.define.route({
          mode: 'rest',
          method: 'POST',
          path: '/invoices/decide',
          mcp: true,
          codeMode: true,
          scopes: ['invoices:decide'],
          description: 'Approve or return an invoice.',
          input: z.object({ invoiceId: z.string() }),
          handler: ({ input, userId, callerAuth }) => ({
            invoiceId: input.invoiceId,
            decidedBy: userId,
            tenantId: callerAuth.metadata?.tenantId ?? null
          })
        }),
        'admin-secret': corge.define.route({
          mode: 'rest',
          method: 'GET',
          path: '/admin-secret',
          auth: 'admin',
          mcp: true,
          codeMode: true,
          description: 'Admin-only route.',
          handler: ({ callerAuth }) => ({ ok: true, kind: callerAuth.kind })
        }),
        'strict-action': corge.define.route({
          mode: 'rest',
          method: 'POST',
          path: '/strict-action',
          auth: 'strict',
          description: 'Strict user route.',
          handler: ({ userId }) => ({ ok: true, userId })
        }),
        'opt-out-route': corge.define.route({
          mode: 'rest',
          method: 'GET',
          path: '/opt-out',
          auth: 'user',
          authResolver: false,
          handler: ({ userId }) => ({ ok: true, userId })
        }),
        'override-route': corge.define.route({
          mode: 'rest',
          method: 'GET',
          path: '/override',
          auth: 'user',
          authResolver: ({ c }) =>
            c.req.header('x-override') === 'yes'
              ? { kind: 'user', userId: 'override-u', role: 'user', metadata: { source: 'route' } }
              : null,
          handler: ({ userId, callerAuth }) => ({ userId, source: callerAuth.metadata?.source ?? null })
        }),
        'multipart-probe': corge.define.route({
          mode: 'rest',
          method: 'POST',
          path: '/multipart-probe',
          auth: 'user',
          handler: async ({ c, userId, rawBody }) => {
            const form = await c.req.formData()
            const field = form.get('note')
            return { userId, note: typeof field === 'string' ? field : null, hadRawBody: rawBody !== undefined }
          }
        }),
        'binary-pdf-probe': corge.define.route({
          mode: 'rest',
          method: 'POST',
          path: '/binary-pdf-probe',
          auth: 'user',
          handler: async ({ c, rawBody }) => {
            const buf = new Uint8Array(await c.req.arrayBuffer())
            return { bytes: buf.byteLength, firstByte: buf[0] ?? null, hadRawBody: rawBody !== undefined }
          }
        }),
        'service-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/service-wf',
          auth: 'user',
          handler: async ({ userId, callerAuth }) => ({
            userId,
            kind: callerAuth.kind,
            provider: callerAuth.provider ?? null,
            tenantId: callerAuth.metadata?.tenantId ?? null
          })
        })
      })
    })
  }

  const mcpPost = (
    app: ReturnType<typeof buildApp>['devApp'],
    body: Record<string, unknown>,
    headers: Record<string, string> = {}
  ) =>
    app.fetch(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers
        },
        body: JSON.stringify(body)
      })
    )

  test('authenticates domain REST routes, built-in routes, and /api/mcp with one app-level authResolver', async () => {
    const { devApp } = buildApp()

    // Public route skips app-level authResolver
    const healthRes = await devApp.request('/api/health')
    assert.equal(healthRes.status, 200)
    assert.equal(resolverCalls, 0)

    // Domain REST route receives full callerAuth & runs resolver under ambient anon
    const invRes = await devApp.request('/api/invoices', { headers: { 'x-test-auth': 'client' } })
    assert.equal(invRes.status, 200)
    assert.equal(lastAmbientRole, 'anon:anon')
    assert.deepEqual(await invRes.json(), {
      userId: 'client-1',
      kind: 'user',
      provider: null,
      tenantId: 't-client'
    })

    // Built-in route (/api/v1/models) also uses app-level authResolver
    const modelsRes = await devApp.request('/api/v1/models', { headers: { 'x-test-auth': 'client' } })
    assert.equal(modelsRes.status, 200)
    const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> }
    assert.deepEqual(
      modelsJson.data.map((m) => m.id),
      ['helper']
    )

    // Built-in /api/code/search uses app-level authResolver + propagates scopes
    const codeSearchRes = await devApp.request('/api/code/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'client' },
      body: JSON.stringify({})
    })
    assert.equal(codeSearchRes.status, 200)
    const codeSearchJson = (await codeSearchRes.json()) as { routes: Array<{ name: string }> }
    const searchedNames = codeSearchJson.routes.map((r) => r.name)
    assert.ok(searchedNames.includes('invoices-list'))
    assert.ok(!searchedNames.includes('invoices-decide'))
  })

  test('falls back cleanly to SDK_API_KEY on null/undefined and hard-rejects when resolver throws 401', async () => {
    const { devApp } = buildApp()

    // REST fallback to SDK_API_KEY
    const restFallback = await devApp.request('/api/admin-secret', {
      headers: { Authorization: 'Bearer test-app-auth-master-key' }
    })
    assert.equal(restFallback.status, 200)

    // /api/mcp fallback to SDK_API_KEY works (not broken by app-level authResolver!)
    const mcpFallback = await mcpPost(
      devApp,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { Authorization: 'Bearer test-app-auth-master-key' }
    )
    assert.equal(mcpFallback.status, 200)
    const mcpBody = await parseMcpBody(mcpFallback)
    const names = ((mcpBody.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    assert.ok(names.includes('invoices-list'))
    assert.ok(names.includes('invoices-decide'))
    assert.ok(names.includes('admin-secret'))

    // Explicit throw inside authResolver hard-rejects without falling back even if SDK_API_KEY is sent
    const hardRejectRest = await devApp.request('/api/invoices', {
      headers: { 'x-test-auth': 'hard-reject', Authorization: 'Bearer test-app-auth-master-key' }
    })
    assert.equal(hardRejectRest.status, 401)
    assert.equal(((await hardRejectRest.json()) as { code: string }).code, 'INVALID_API_KEY')

    const hardRejectMcp = await mcpPost(
      devApp,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { 'x-test-auth': 'hard-reject', Authorization: 'Bearer test-app-auth-master-key' }
    )
    assert.equal(hardRejectMcp.status, 401)
  })

  test('supports per-route authResolver override and authResolver: false opt-out', async () => {
    const { devApp } = buildApp()

    // Opt-out route ignores app-level x-test-auth and requires standard auth
    const optOutDenied = await devApp.request('/api/opt-out', { headers: { 'x-test-auth': 'client' } })
    assert.equal(optOutDenied.status, 401)
    const optOutOk = await devApp.request('/api/opt-out', {
      headers: { Authorization: 'Bearer test-app-auth-master-key' }
    })
    assert.equal(optOutOk.status, 200)

    // Route-level resolver overrides app-level resolver
    const overrideRes = await devApp.request('/api/override', {
      headers: { 'x-test-auth': 'client', 'x-override': 'yes' }
    })
    assert.equal(overrideRes.status, 200)
    assert.deepEqual(await overrideRes.json(), { userId: 'override-u', source: 'route' })
  })

  test('enforces fail-closed anon/empty-user/admin/strict invariants on REST and /api/mcp', async () => {
    const { devApp } = buildApp()

    for (const badMode of ['anon-role', 'anon-kind', 'empty-user', 'whitespace-user', 'literal-anon-user']) {
      assert.equal((await devApp.request('/api/invoices', { headers: { 'x-test-auth': badMode } })).status, 401)
      assert.equal(
        (await mcpPost(devApp, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'x-test-auth': badMode })).status,
        401
      )
    }

    // Empty-userId service caller is blocked from user-owned chat creation (401)
    const svcChatRes = await devApp.request('/api/chats', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'service' },
      body: JSON.stringify({ title: 'Should fail' })
    })
    assert.equal(svcChatRes.status, 401)

    // kind=service with role=user is blocked from auth: 'admin' (403) and auth: 'strict' (401)
    assert.equal((await devApp.request('/api/admin-secret', { headers: { 'x-test-auth': 'service' } })).status, 403)
    assert.equal(
      (await devApp.request('/api/strict-action', { method: 'POST', headers: { 'x-test-auth': 'service' } })).status,
      401
    )

    // kind=service with role=admin is permitted on auth: 'admin' and auth: 'strict'
    assert.equal((await devApp.request('/api/admin-secret', { headers: { 'x-test-auth': 'service-admin' } })).status, 200)
    assert.equal(
      (await devApp.request('/api/strict-action', { method: 'POST', headers: { 'x-test-auth': 'service-admin' } })).status,
      200
    )

    // enforceAgentAccess respects custom callerAuth (non-admin denied on admin agent with 403, not Firebase 401)
    const adminAgentDenied = await devApp.request('/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'client' },
      body: JSON.stringify({ model: 'adminOnly', messages: [{ role: 'user', content: 'hi' }] })
    })
    assert.equal(adminAgentDenied.status, 403)
  })

  test('propagates callerAuth (kind=service, provider, metadata, scopes) through MCP tools and Code Mode', async () => {
    const { devApp } = buildApp()

    // MCP tools/list: client vs manager vs service
    const clientList = await parseMcpBody(
      await mcpPost(devApp, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { 'x-test-auth': 'client' })
    )
    const clientNames = ((clientList.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    assert.ok(clientNames.includes('invoices-list'))
    assert.ok(!clientNames.includes('invoices-decide'))
    assert.ok(!clientNames.includes('admin-secret'))
    assert.ok(clientNames.includes('corge_search'))
    assert.ok(clientNames.includes('corge_execute'))

    // Service caller with empty userId sees scoped MCP tool AND Code Mode tools
    const svcList = await parseMcpBody(
      await mcpPost(devApp, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { 'x-test-auth': 'service' })
    )
    const svcNames = ((svcList.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name)
    assert.ok(svcNames.includes('invoices-list'))
    assert.ok(!svcNames.includes('invoices-decide'))
    assert.ok(!svcNames.includes('admin-secret'))
    assert.ok(svcNames.includes('corge_search'))
    assert.ok(svcNames.includes('corge_execute'))

    // MCP tools/call forwards callerAuth metadata & provides cloned rawBody to authResolver
    const svcCallRes = await mcpPost(
      devApp,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'invoices-list', arguments: {} } },
      { 'x-test-auth': 'service' }
    )
    assert.equal(svcCallRes.status, 200)
    assert.equal(JSON.parse(lastRawBody ?? '{}').method, 'tools/call')
    const svcCallBody = await parseMcpBody(svcCallRes)
    const svcText = ((svcCallBody.result as { content: Array<{ text: string }> }).content[0]?.text ?? '')
    assert.deepEqual(JSON.parse(svcText), {
      userId: '',
      kind: 'service',
      provider: 'erp-sync',
      tenantId: 't-svc'
    })

    // MCP corge_search for service caller exposes routes-only namespace (no files/tasks/db!)
    const svcSearchRes = await mcpPost(
      devApp,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'corge_search', arguments: {} } },
      { 'x-test-auth': 'service' }
    )
    const svcSearchBody = await parseMcpBody(svcSearchRes)
    const svcSearchData = JSON.parse(
      ((svcSearchBody.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}')
    ) as { sdkNamespaces: string[]; routes: Array<{ name: string }> }
    assert.deepEqual(svcSearchData.sdkNamespaces, ['routes'])
    const svcRouteNames = svcSearchData.routes.map((r) => r.name)
    assert.ok(svcRouteNames.includes('invoices-list'))
    assert.ok(!svcRouteNames.includes('invoices-decide'))
    assert.ok(!svcRouteNames.includes('admin-secret'))

    // Code Mode execution for service caller invokes scoped route with preserved callerAuth metadata...
    const codeExecRes = await devApp.request('/api/code/execute', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'service' },
      body: JSON.stringify({ code: 'return await corge.call("invoices-list", {})' })
    })
    assert.equal(codeExecRes.status, 200)
    const codeExecJson = (await codeExecRes.json()) as { result: Record<string, unknown> }
    assert.deepEqual(codeExecJson.result, {
      userId: '',
      kind: 'service',
      provider: 'erp-sync',
      tenantId: 't-svc'
    })

    // ...and denies unpermitted routes & user-owned SDK capabilities (e.g. files.list)
    const deniedCodeRoute = await devApp.request('/api/code/execute', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'service' },
      body: JSON.stringify({ code: 'return await corge.call("invoices-decide", { invoiceId: "1" })' })
    })
    assert.equal(deniedCodeRoute.status, 403)

    const deniedCodeFiles = await devApp.request('/api/code/execute', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'service' },
      body: JSON.stringify({ code: 'return await corge.files.list()' })
    })
    assert.equal(deniedCodeFiles.status, 403)
  })

  test('preserves multipart/form-data and binary application/pdf streams when app-level authResolver is active', async () => {
    const { devApp } = buildApp()
    const form = new FormData()
    form.set('note', 'hello-multipart')
    const res = await devApp.fetch(
      new Request('http://localhost/api/multipart-probe', {
        method: 'POST',
        headers: { 'x-test-auth': 'client' },
        body: form
      })
    )
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { userId: 'client-1', note: 'hello-multipart', hadRawBody: false })

    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])
    const pdfRes = await devApp.fetch(
      new Request('http://localhost/api/binary-pdf-probe', {
        method: 'POST',
        headers: { 'x-test-auth': 'client', 'content-type': 'application/pdf' },
        body: pdfBytes
      })
    )
    assert.equal(pdfRes.status, 200)
    assert.deepEqual(await pdfRes.json(), { bytes: 5, firstByte: 0x25, hadRawBody: false })
  })

  test('isolates empty-userId service workflows by provider, preserves callerAuth, and enforces task polling ownership', async () => {
    const prevInMemory = corge.config.tasks.inMemory
    corge.define.config({ tasks: { inMemory: true, useCloudTasks: false } })
    try {
      const { devApp } = buildApp()

      // Same Idempotency-Key across two different service providers must NOT collide
      const svcARes = await devApp.request('/api/service-wf', {
        method: 'POST',
        headers: { 'x-test-auth': 'service', 'idempotency-key': 'shared-svc-key' },
        body: '{}'
      })
      const svcBRes = await devApp.request('/api/service-wf', {
        method: 'POST',
        headers: { 'x-test-auth': 'service-other', 'idempotency-key': 'shared-svc-key' },
        body: '{}'
      })
      assert.equal(svcARes.status, 200)
      assert.equal(svcBRes.status, 200)
      assert.deepEqual(await svcARes.json(), { userId: '', kind: 'service', provider: 'erp-sync', tenantId: 't-svc' })
      assert.deepEqual(await svcBRes.json(), { userId: '', kind: 'service', provider: 'other-svc', tenantId: 't-other' })

      // Async 202 task owned by erp-sync can be polled by erp-sync (200) but denied to other-svc & normal user (403)
      const asyncRes = await devApp.request('/api/service-wf?wait=false', {
        method: 'POST',
        headers: { 'x-test-auth': 'service' },
        body: '{}'
      })
      assert.equal(asyncRes.status, 202)
      const { taskId } = (await asyncRes.json()) as { taskId: string }
      await new Promise((r) => setImmediate(r))

      const ownerPoll = await devApp.request(`/api/tasks/${taskId}`, { headers: { 'x-test-auth': 'service' } })
      assert.equal(ownerPoll.status, 200)
      assert.deepEqual(await ownerPoll.json(), { userId: '', kind: 'service', provider: 'erp-sync', tenantId: 't-svc' })

      const otherSvcPoll = await devApp.request(`/api/tasks/${taskId}`, { headers: { 'x-test-auth': 'service-other' } })
      assert.equal(otherSvcPoll.status, 403)

      const userPoll = await devApp.request(`/api/tasks/${taskId}`, { headers: { 'x-test-auth': 'client' } })
      assert.equal(userPoll.status, 403)
    } finally {
      corge.define.config({ tasks: { inMemory: prevInMemory } })
    }
  })
})
