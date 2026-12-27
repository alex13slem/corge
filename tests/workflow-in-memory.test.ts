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
})
