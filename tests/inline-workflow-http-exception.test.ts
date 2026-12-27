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
})
