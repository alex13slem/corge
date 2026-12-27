import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { z } from 'zod'
import { corge } from '../src/index'
import { clearInMemoryTasks } from '../src/tasks/memory'

const deferred = <T = void>() => {
  let resolve!: (val: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('in-memory workflow execution mode (no Firestore required)', () => {
  const savedItems: string[] = []
  let runCounter = 0
  let rollbackCount = 0
  let observedSignal: AbortSignal | undefined
  let activeGate: ReturnType<typeof deferred<void>> | undefined
  let enteredStep: ReturnType<typeof deferred<void>> | undefined
  let throwOnAbort = false

  const authResolver: corge.types.CallerAuthResolver = ({ c }) => {
    const uid = c.req.header('x-test-user')
    return uid ? { kind: 'user', userId: uid, role: 'user' } : null
  }

  const createTestApp = () =>
    corge.createApp({
      routes: corge.define.routes({
        'mem-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/mem-wf',
          auth: 'user',
          authResolver,
          input: z.object({
            label: z.string(),
            nonRetryable: z.boolean().optional(),
            plainError: z.boolean().optional(),
            useGate: z.boolean().optional()
          }),
          handler: async ({ input, step, corge: ctx, signal }) => {
            const runIndex = ++runCounter
            observedSignal = signal
            const gate = input.useGate ? activeGate : undefined
            const added = await step('add-item', {
              fn: async () => {
                savedItems.push(input.label)
                return input.label
              },
              rollback: async (val) => {
                rollbackCount += 1
                await nextTurn()
                const idx = savedItems.indexOf(val)
                if (idx >= 0) savedItems.splice(idx, 1)
              }
            })
            if (gate) {
              enteredStep?.resolve()
              await new Promise<void>((resolve, reject) => {
                const onAbort = () => (throwOnAbort ? reject(new Error('aborted')) : resolve())
                if (signal.aborted) onAbort()
                else signal.addEventListener('abort', onAbort, { once: true })
                void gate.promise.then(resolve, reject)
              })
            }
            await step('finalize', {
              retry: 0,
              fn: async () => {
                if (input.nonRetryable) ctx.errors.nonRetryableError('Duplicate label', 'DUPLICATE')
                if (input.plainError) throw new Error('boom')
                return true
              }
            })
            return { ok: true, label: added, runs: runIndex }
          }
        })
      })
    })

  const asUser = (userId: string) => corge.withState({ env: { ...corge.env, isDev: true }, userId, role: 'user' })

  const waitForTerminal = async (userId: string, taskId: string) => {
    for (let i = 0; i < 500; i++) {
      const st = await asUser(userId).tasks.status(taskId)
      if (st.status !== 'running' && st.status !== 'compensating') return st
      await nextTurn()
    }
    throw new Error(`Timed out waiting for task ${taskId} to reach terminal state`)
  }

  const post = (
    app: ReturnType<typeof createTestApp>['devApp'],
    body: Record<string, unknown>,
    opts?: { user?: string; idemKey?: string; waitFalse?: boolean }
  ) => {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-test-user': opts?.user ?? 'u1'
    }
    if (opts?.idemKey) headers['idempotency-key'] = opts.idemKey
    const url = opts?.waitFalse ? 'http://localhost/api/mem-wf?wait=false' : 'http://localhost/api/mem-wf'
    return app.fetch(new Request(url, { method: 'POST', headers, body: JSON.stringify(body) }))
  }

  beforeEach(() => {
    savedItems.length = 0
    runCounter = 0
    rollbackCount = 0
    observedSignal = undefined
    activeGate = undefined
    enteredStep = undefined
    throwOnAbort = false
    clearInMemoryTasks()
    corge.define.config({ tasks: { inMemory: true, useCloudTasks: false } })
  })

  afterEach(() => {
    clearInMemoryTasks()
    corge.define.config({ tasks: { inMemory: false, useCloudTasks: false } })
  })

  test('executes sync workflow end-to-end without Firestore', async () => {
    const { devApp } = createTestApp()
    const res = await post(devApp, { label: 'inv-1' })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true, label: 'inv-1', runs: 1 })
    assert.deepEqual(savedItems, ['inv-1'])
  })

  test('runs Saga rollback and records nonRetryable and errorCode on status', async () => {
    const { devApp } = createTestApp()
    const res = await post(devApp, { label: 'inv-nr', nonRetryable: true }, { waitFalse: true, user: 'owner-nr' })
    assert.equal(res.status, 202)
    const { taskId } = (await res.json()) as { taskId: string }

    const st = await waitForTerminal('owner-nr', taskId)
    assert.deepEqual(savedItems, [])
    assert.equal(st.status, 'errored')
    assert.equal(st.nonRetryable, true)
    assert.equal(st.errorCode, 'DUPLICATE')

    const res5xx = await post(devApp, { label: 'inv-5xx', plainError: true }, { waitFalse: true, user: 'owner-5xx' })
    const { taskId: task5xx } = (await res5xx.json()) as { taskId: string }
    const st5xx = await waitForTerminal('owner-5xx', task5xx)
    assert.equal(st5xx.status, 'errored')
    assert.equal(st5xx.nonRetryable, undefined)
    assert.equal(st5xx.errorCode, undefined)
  })

  test('deduplicates sequential and concurrent wait=true calls with idempotency-key', async () => {
    const { devApp } = createTestApp()
    activeGate = deferred()
    enteredStep = deferred()
    const firstPromise = post(devApp, { label: 'inv-once', useGate: true }, { idemKey: 'idem-concurrent' })
    await enteredStep.promise
    const secondPromise = post(devApp, { label: 'inv-once', useGate: true }, { idemKey: 'idem-concurrent' })
    await nextTurn()
    activeGate.resolve()

    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.deepEqual(await first.json(), { ok: true, label: 'inv-once', runs: 1 })
    assert.deepEqual(await second.json(), { ok: true, label: 'inv-once', runs: 1 })
    assert.equal(runCounter, 1)
    assert.deepEqual(savedItems, ['inv-once'])

    const third = await post(devApp, { label: 'inv-once' }, { idemKey: 'idem-concurrent' })
    assert.equal(third.status, 200)
    assert.equal(runCounter, 1)
  })

  test('supports async wait=false returning 202 and enforces status ownership', async () => {
    const { devApp } = createTestApp()
    const res = await post(devApp, { label: 'inv-async' }, { waitFalse: true, user: 'owner-1' })
    assert.equal(res.status, 202)
    const { taskId } = (await res.json()) as { taskId: string }
    assert.ok(taskId.startsWith('mem_'))

    assert.equal((await waitForTerminal('owner-1', taskId)).status, 'completed')
    await assert.rejects(
      () => asUser('other-2').tasks.status(taskId),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
    )
  })

  test('cancel aborts running wait=true task, returns 409 TASK_CANCELLED, and runs rollback once', async () => {
    const { devApp } = createTestApp()
    activeGate = deferred()
    enteredStep = deferred()
    throwOnAbort = true
    const runPromise = post(devApp, { label: 'inv-cancel', useGate: true }, { user: 'owner-c', idemKey: 'idem-cancel' })
    await enteredStep.promise

    const asyncRes = await post(devApp, { label: 'inv-cancel' }, { user: 'owner-c', idemKey: 'idem-cancel', waitFalse: true })
    const { taskId } = (await asyncRes.json()) as { taskId: string }
    const cancelled = await asUser('owner-c').tasks.cancel(taskId)
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(observedSignal?.aborted, true)

    const waitRes = await runPromise
    assert.equal(waitRes.status, 409)
    const body = (await waitRes.json()) as { error?: { code?: string }; code?: string }
    assert.equal(body.error?.code ?? body.code, 'TASK_CANCELLED')
    assert.equal(rollbackCount, 1)
    assert.deepEqual(savedItems, [])
    assert.equal((await asUser('owner-c').tasks.status(taskId)).status, 'cancelled')
  })

  test('stale cancelled epoch finishing late cannot overwrite a newer epoch on same dedupeKey', async () => {
    const { devApp } = createTestApp()
    const firstGate = deferred()
    activeGate = firstGate
    enteredStep = deferred()
    const firstRes = await post(devApp, { label: 'ep-0', useGate: true }, { user: 'owner-ep', idemKey: 'idem-ep', waitFalse: true })
    const { taskId } = (await firstRes.json()) as { taskId: string }
    await enteredStep.promise

    assert.equal((await asUser('owner-ep').tasks.cancel(taskId)).status, 'cancelled')
    activeGate = undefined
    const secondRes = await post(devApp, { label: 'ep-1' }, { user: 'owner-ep', idemKey: 'idem-ep' })
    assert.equal(secondRes.status, 200)
    assert.deepEqual(await secondRes.json(), { ok: true, label: 'ep-1', runs: 2 })

    firstGate.resolve()
    await nextTurn()
    const finalStatus = await asUser('owner-ep').tasks.status(taskId)
    assert.equal(finalStatus.status, 'completed')
    assert.deepEqual(finalStatus.response, { ok: true, label: 'ep-1', runs: 2 })
  })

  test('signal returns 501 NOT_IMPLEMENTED and enforces ownership without touching Firestore', async () => {
    const { devApp } = createTestApp()
    const res = await post(devApp, { label: 'inv-sig' }, { waitFalse: true, user: 'owner-s' })
    const { taskId } = (await res.json()) as { taskId: string }
    await waitForTerminal('owner-s', taskId)

    await assert.rejects(
      () => asUser('other-s').tasks.signal(taskId, 'approve'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 403
    )
    await assert.rejects(
      () => asUser('owner-s').tasks.signal(taskId, 'approve'),
      (err: unknown) => corge.errors.isCorgeHttpException(err) && err.status === 501 && err.code === 'NOT_IMPLEMENTED'
    )
  })

  test('fails fast with 500 TASKS_CONFIG_ERROR when useCloudTasks and inMemory are both true', async () => {
    corge.define.config({ tasks: { inMemory: true, useCloudTasks: true } })
    const { devApp } = createTestApp()
    const res = await post(devApp, { label: 'inv-prod' })
    assert.equal(res.status, 500)
    const body = (await res.json()) as { error?: { code?: string }; code?: string }
    assert.equal(body.error?.code ?? body.code, 'TASKS_CONFIG_ERROR')
  })

  test('preserves CorgeHttpException status/extra on wait=false GET /api/tasks/:taskId polling', async () => {
    const { devApp } = corge.createApp({
      authResolver,
      routes: corge.define.routes({
        'conflict-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/conflict-wf',
          handler: async ({ step }) => {
            await step('check', async () => {
              corge.errors.httpError(409, 'Already finalized', 'OFFER_CONFLICT', {
                extra: { currentOffer: { id: 77, status: 'confirmed' } }
              })
            })
            return { ok: true }
          }
        })
      })
    })

    const asyncRes = await devApp.request('/api/conflict-wf?wait=false', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'u-conflict' },
      body: '{}'
    })
    assert.equal(asyncRes.status, 202)
    const { taskId } = (await asyncRes.json()) as { taskId: string }
    await waitForTerminal('u-conflict', taskId)

    const pollRes = await devApp.request(`/api/tasks/${taskId}`, {
      headers: { 'x-test-user': 'u-conflict' }
    })
    assert.equal(pollRes.status, 409)
    const body = (await pollRes.json()) as { code: string; currentOffer?: { id: number; status: string } }
    assert.equal(body.code, 'OFFER_CONFLICT')
    assert.deepEqual(body.currentOffer, { id: 77, status: 'confirmed' })
  })

  test('isolates prod vs dev in-memory tasks, suppresses post-cancel onCommit hooks, decouples caller disconnect, detaches on maxWaitMs, and supports progress + continueAsNew', async () => {
    let commitHooksFired = 0
    const lateStepGate = deferred<void>()
    const lateStepEntered = deferred<void>()
    const detachGate = deferred<void>()
    const detachEntered = deferred<void>()
    const disconnectGate = deferred<void>()
    const disconnectEntered = deferred<void>()

    const { app, devApp } = corge.createApp({
      authResolver,
      routes: corge.define.routes({
        'env-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/env-wf',
          handler: async ({ corge: ctx }) => ({ env: ctx.env.isDev ? 'dev' : 'prod' })
        }),
        'cancel-hook-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/cancel-hook-wf',
          handler: async ({ step }) => {
            step.onCommit?.(async () => {
              commitHooksFired += 1
            })
            await step('work', {
              fn: async () => {
                savedItems.push('before-cancel')
                lateStepEntered.resolve()
                await lateStepGate.promise
                return 'before-cancel'
              },
              rollback: async (val) => {
                const idx = savedItems.indexOf(val)
                if (idx >= 0) savedItems.splice(idx, 1)
              }
            })
            return { ok: true }
          }
        }),
        'progress-detach-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/progress-detach-wf',
          handler: async ({ step }) => {
            await step.progress({ percent: 50, stage: 'halfway' })
            detachEntered.resolve()
            await detachGate.promise
            return { done: true }
          }
        }),
        'disconnect-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/disconnect-wf',
          handler: async () => {
            disconnectEntered.resolve()
            await disconnectGate.promise
            return { survived: true }
          }
        }),
        'continue-wf': corge.define.route({
          mode: 'workflow',
          method: 'POST',
          path: '/continue-wf',
          input: z.object({ n: z.number() }),
          handler: async ({ input, step }) => {
            if (input.n < 3) return step.continueAsNew({ n: input.n + 1 })
            return { finalN: input.n }
          }
        })
      })
    })

    // 1. Prod vs Dev isolation on same dedupeKey
    const devRes = await devApp.request('/api/env-wf', {
      method: 'POST',
      headers: { 'x-test-user': 'u1', 'idempotency-key': 'same-key' },
      body: '{}'
    })
    const prodRes = await app.request('/api/env-wf', {
      method: 'POST',
      headers: { 'x-test-user': 'u1', 'idempotency-key': 'same-key' },
      body: '{}'
    })
    assert.deepEqual(await devRes.json(), { env: 'dev' })
    assert.deepEqual(await prodRes.json(), { env: 'prod' })

    // 2. Post-cancel onCommit hook must NOT fire even if workflow ignores abort and returns
    const hookRun = devApp.request('/api/cancel-hook-wf', {
      method: 'POST',
      headers: { 'x-test-user': 'u-hook', 'idempotency-key': 'hook-k' },
      body: '{}'
    })
    await lateStepEntered.promise
    const hookAsync = await devApp.request('/api/cancel-hook-wf?wait=false', {
      method: 'POST',
      headers: { 'x-test-user': 'u-hook', 'idempotency-key': 'hook-k' },
      body: '{}'
    })
    const { taskId: hookTaskId } = (await hookAsync.json()) as { taskId: string }
    await asUser('u-hook').tasks.cancel(hookTaskId)
    lateStepGate.resolve()
    const hookWaitRes = await hookRun
    assert.equal(hookWaitRes.status, 409)
    assert.equal(commitHooksFired, 0)
    assert.deepEqual(savedItems, [])

    // 3. Caller 1 disconnect does NOT abort shared deduplicated task for Caller 2
    const caller1Abort = new AbortController()
    const caller1Promise = devApp.fetch(
      new Request('http://localhost/api/disconnect-wf', {
        method: 'POST',
        headers: { 'x-test-user': 'u-shared', 'idempotency-key': 'shared-k' },
        body: '{}',
        signal: caller1Abort.signal
      })
    )
    await disconnectEntered.promise
    const caller2Promise = devApp.request('/api/disconnect-wf', {
      method: 'POST',
      headers: { 'x-test-user': 'u-shared', 'idempotency-key': 'shared-k' },
      body: '{}'
    })
    caller1Abort.abort(new Error('client disconnected'))
    await Promise.resolve(caller1Promise).catch(() => {})
    disconnectGate.resolve()
    const caller2Res = await caller2Promise
    assert.equal(caller2Res.status, 200)
    assert.deepEqual(await caller2Res.json(), { survived: true })

    // 4. maxWaitMs detaches to 202 and step.progress is reported via GET /api/tasks/:taskId
    const prevMaxWait = corge.config.limits.maxWaitMs
    corge.config.limits.maxWaitMs = 25
    try {
      const detachRes = await devApp.request('/api/progress-detach-wf', {
        method: 'POST',
        headers: { 'x-test-user': 'u-prog' },
        body: '{}'
      })
      assert.equal(detachRes.status, 202)
      const { taskId: progTaskId } = (await detachRes.json()) as { taskId: string }
      await detachEntered.promise
      const runningPoll = await devApp.request(`/api/tasks/${progTaskId}`, {
        headers: { 'x-test-user': 'u-prog' }
      })
      assert.equal(runningPoll.status, 202)
      const runningBody = (await runningPoll.json()) as { progress?: { percent?: number; stage?: string } }
      assert.deepEqual(runningBody.progress, { percent: 50, stage: 'halfway' })
      detachGate.resolve()
      await waitForTerminal('u-prog', progTaskId)
      const donePoll = await devApp.request(`/api/tasks/${progTaskId}`, {
        headers: { 'x-test-user': 'u-prog' }
      })
      assert.equal(donePoll.status, 200)
      assert.deepEqual(await donePoll.json(), { done: true })
    } finally {
      corge.config.limits.maxWaitMs = prevMaxWait
    }

    // 5. step.continueAsNew executes inline cleanly
    const contRes = await devApp.request('/api/continue-wf', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'u-cont' },
      body: JSON.stringify({ n: 1 })
    })
    assert.equal(contRes.status, 200)
    assert.deepEqual(await contRes.json(), { finalN: 3 })
  })
})
