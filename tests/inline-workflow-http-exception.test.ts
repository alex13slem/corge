import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { corge } from '../src/index'

describe('inline workflow dispatch preserves CorgeHttpException', () => {
  const savedItems: string[] = []

  beforeEach(() => {
    savedItems.length = 0
  })

  const runInline = (failure?: 'conflict' | 'non-retryable' | 'plain') =>
    corge
      .withState({ env: { ...corge.env, isDev: true }, userId: 'u1', role: 'user' })
      .internals.workflows.dispatch(
        'inline-wf',
        async (_input, step) => {
          await step('add-item', {
            fn: async () => {
              savedItems.push('inv-1')
              return 'inv-1'
            },
            rollback: async (val) => {
              const idx = savedItems.indexOf(val)
              if (idx >= 0) savedItems.splice(idx, 1)
            }
          })
          await step('finalize', {
            retry: 1,
            fn: async () => {
              if (failure === 'conflict') corge.errors.httpError(409, 'Duplicate label', 'DUPLICATE')
              if (failure === 'non-retryable') corge.errors.nonRetryableError('Bad state', 'BAD_STATE')
              if (failure === 'plain') throw new Error('unexpected boom')
              return true
            }
          })
          return { ok: true }
        },
        {},
        { mode: 'workflow', wait: true }
      )

  test('runs Saga rollback and preserves 409 status and error code for CorgeHttpException', async () => {
    await assert.rejects(
      () => runInline('conflict'),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 409 && err.code === 'DUPLICATE'
    )
    assert.deepEqual(savedItems, [])
  })

  test('maps NonRetryableError to 400 and plain Error to 502 WORKFLOW_ERROR', async () => {
    await assert.rejects(
      () => runInline('non-retryable'),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 400 && err.code === 'BAD_STATE'
    )
    assert.deepEqual(savedItems, [])

    await assert.rejects(
      () => runInline('plain'),
      (err: unknown) =>
        corge.errors.isCorgeHttpException(err) && err.status === 502 && err.code === 'WORKFLOW_ERROR'
    )
    assert.deepEqual(savedItems, [])
  })

  test('Firestore workflow execute + status route preserves 4xx CorgeHttpException status, code, and extra without retrying', async () => {
    const store = new Map<string, Record<string, unknown>>()
    interface FakeDocRef {
      id: string
      firestore: FakeDb
      get: () => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>
      set: (data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => Promise<void>
    }
    interface FakeDb {
      collection: (col: string) => { doc: (id: string) => FakeDocRef }
      runTransaction: <T>(
        fn: (tx: {
          get: (ref: FakeDocRef) => Promise<{ exists: boolean; data: () => Record<string, unknown> | undefined }>
          set: (ref: FakeDocRef, data: Record<string, unknown>, opts?: { merge?: boolean; mergeFields?: string[] }) => void
        }) => Promise<T>
      ) => Promise<T>
    }
    const makeDocRef = (path: string): FakeDocRef => ({
      id: path.split('/').pop()!,
      firestore: fakeDb,
      get: async () => ({ exists: store.has(path), data: () => (store.has(path) ? { ...store.get(path)! } : undefined) }),
      set: async (data, opts) => {
        const prev = opts?.merge || opts?.mergeFields ? (store.get(path) ?? {}) : {}
        store.set(path, { ...prev, ...data })
      }
    })
    const fakeDb: FakeDb = {
      collection: (col) => ({ doc: (id) => makeDocRef(`${col}/${id}`) }),
      runTransaction: async (fn) =>
        fn({
          get: (ref) => ref.get(),
          set: (ref, data, opts) => {
            const prev = opts?.merge || opts?.mergeFields ? (store.get(`_tasks/${ref.id}`) ?? {}) : {}
            store.set(`_tasks/${ref.id}`, { ...prev, ...data })
          }
        })
    }

    const makeMockClient = (base: typeof corge) => {
      ;(base.db as unknown as { firestore: () => unknown }).firestore = () => fakeDb
      const origWithState = base.withState
      ;(base as unknown as { withState: typeof origWithState }).withState = (st) => makeMockClient(origWithState(st))
      return base
    }
    const client = makeMockClient(corge.withState({ env: { ...corge.env, isDev: true }, userId: 'u-fs', role: 'user' }))
    let attempts = 0
    store.set('_tasks/task_409', {
      taskId: 'task_409',
      workflowName: 'fs-conflict',
      status: 'running',
      epoch: 0,
      userId: 'u-fs',
      userRole: 'user',
      params: {},
      steps: {},
      compensatedSteps: {}
    })
    await client.internals.workflows.execute(
      { taskId: 'task_409', workflowName: 'fs-conflict', params: {}, isDev: true, expectedEpoch: 0 },
      {
        'fs-conflict': {
          mode: 'workflow',
          runTask: async (_p, step) => {
            attempts += 1
            await step('fail-409', async () => {
              client.errors.httpError(409, 'Already confirmed', 'OFFER_CONFLICT', {
                extra: { currentOffer: { id: 99, status: 'confirmed' } }
              })
            })
          }
        }
      }
    )
    assert.equal(attempts, 1)
    const st = await client.tasks.status('task_409')
    assert.equal(st.status, 'errored')
    assert.equal(st.errorStatus, 409)
    assert.equal(st.errorCode, 'OFFER_CONFLICT')
    assert.deepEqual(st.errorBody, { currentOffer: { id: 99, status: 'confirmed' } })

    const { devApp } = client.createApp({
      authResolver: ({ c }) => (c.req.header('x-u') ? { kind: 'user', userId: c.req.header('x-u')!, role: 'user' } : null)
    })
    const pollRes = await devApp.request('/api/tasks/task_409', { headers: { 'x-u': 'u-fs' } })
    assert.equal(pollRes.status, 409)
    const body = (await pollRes.json()) as { code: string; currentOffer?: { id: number; status: string } }
    assert.equal(body.code, 'OFFER_CONFLICT')
    assert.deepEqual(body.currentOffer, { id: 99, status: 'confirmed' })
  })
})
