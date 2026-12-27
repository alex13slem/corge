import { randomUUID } from 'node:crypto'
import type { DbRole } from '../config'
import type { EntryId } from '../db'
import type { TaskStatus, TaskStatusRecord } from './schema'

const MAX_IN_MEMORY_TASKS = 1000

interface InMemoryTaskEntry {
  record: TaskStatusRecord<unknown>
  userId: EntryId
  userRole: DbRole
  epoch: number
  expiresAtMs: number
  inFlight?: Promise<unknown>
}

const memoryTasks = new Map<string, InMemoryTaskEntry>()

const pruneInMemoryTasks = (nowMs = Date.now()): void => {
  for (const [id, entry] of memoryTasks) {
    if (entry.record.status !== 'running' && entry.expiresAtMs <= nowMs) memoryTasks.delete(id)
  }
  if (memoryTasks.size <= MAX_IN_MEMORY_TASKS) return
  for (const [id, entry] of memoryTasks) {
    if (memoryTasks.size <= MAX_IN_MEMORY_TASKS) break
    if (entry.record.status !== 'running') memoryTasks.delete(id)
  }
}

export const assertInMemoryTasksAllowed = (useCloudTasks: boolean, onInvalid: (msg: string) => never): void => {
  if (useCloudTasks) onInvalid('tasks.inMemory cannot be enabled when Cloud Tasks are active')
}

export const createLinkedAbortController = (signal?: AbortSignal): { controller: AbortController; dispose: () => void } => {
  const controller = new AbortController()
  if (!signal) return { controller, dispose: () => {} }
  const onAbort = () => controller.abort(signal.reason)
  if (signal.aborted) controller.abort(signal.reason)
  else signal.addEventListener('abort', onAbort, { once: true })
  return { controller, dispose: () => signal.removeEventListener('abort', onAbort) }
}

export const createInMemoryTaskId = (deterministicId?: string): string =>
  deterministicId ?? `mem_${randomUUID().replace(/-/g, '').slice(0, 20)}`

export const initOrReuseInMemoryTask = (
  taskId: string,
  workflowName: string,
  userId: EntryId,
  userRole: DbRole,
  ttlMs: number,
  onForbidden: () => never
):
  | { settled: true; response: unknown }
  | { settled: false; shouldDispatch: boolean; entry: InMemoryTaskEntry } => {
  const nowMs = Date.now()
  pruneInMemoryTasks(nowMs)
  const existing = memoryTasks.get(taskId)
  if (existing) {
    if (existing.userId && existing.userId !== userId && userRole !== 'admin') onForbidden()
    if (existing.record.status === 'completed') return { settled: true, response: existing.record.response }
    if (existing.record.status === 'running' || existing.record.status === 'compensating') {
      return { settled: false, shouldDispatch: false, entry: existing }
    }
  }
  const nowIso = new Date(nowMs).toISOString()
  const epoch = existing ? existing.epoch + 1 : 0
  const entry: InMemoryTaskEntry = {
    userId,
    userRole,
    epoch,
    expiresAtMs: nowMs + ttlMs,
    record: {
      taskId,
      workflowName,
      status: 'running',
      userId,
      epoch,
      activeRunId: null,
      lastHeartbeatAt: nowMs,
      compensatedSteps: {},
      createdAt: nowIso,
      updatedAt: nowIso
    }
  }
  memoryTasks.set(taskId, entry)
  return { settled: false, shouldDispatch: true, entry }
}

export const classifyInMemoryError = (
  err: unknown,
  isHttp: (e: unknown) => e is { status: number; code?: string },
  isNonRetryable: (e: unknown) => boolean
): { nonRetryable?: boolean; errorCode?: string } => {
  if (isHttp(err)) return err.status >= 400 && err.status < 500 ? { nonRetryable: true, errorCode: err.code } : {}
  if (!isNonRetryable(err)) return {}
  const code = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined
  return { nonRetryable: true, errorCode: code ?? 'NON_RETRYABLE_ERROR' }
}

export const completeInMemoryTask = (entry: InMemoryTaskEntry, response: unknown, ttlMs: number): void => {
  if (memoryTasks.get(entry.record.taskId) !== entry || entry.record.status === 'cancelled') return
  const nowMs = Date.now()
  entry.expiresAtMs = nowMs + ttlMs
  entry.record = { ...entry.record, status: 'completed', response, updatedAt: new Date(nowMs).toISOString() }
}

export const failInMemoryTask = (
  entry: InMemoryTaskEntry,
  error: string,
  ttlMs: number,
  meta?: { nonRetryable?: boolean; errorCode?: string }
): void => {
  if (memoryTasks.get(entry.record.taskId) !== entry || entry.record.status === 'cancelled') return
  const nowMs = Date.now()
  entry.expiresAtMs = nowMs + ttlMs
  entry.record = {
    ...entry.record,
    status: 'errored',
    error,
    ...(meta?.nonRetryable ? { nonRetryable: true } : {}),
    ...(meta?.errorCode ? { errorCode: meta.errorCode } : {}),
    updatedAt: new Date(nowMs).toISOString()
  }
}

export const getInMemoryTask = (taskId: string): TaskStatusRecord<unknown> | undefined => {
  pruneInMemoryTasks()
  const entry = memoryTasks.get(taskId)
  return entry ? { ...entry.record } : undefined
}

export const cancelInMemoryTask = (
  taskId: string,
  ttlMs: number,
  assertOwner: (data: Record<string, unknown> | undefined) => void
): { status: TaskStatus; alreadyTerminal: boolean; nextEpoch: number } => {
  pruneInMemoryTasks()
  const entry = memoryTasks.get(taskId)
  assertOwner(entry ? { ...entry.record } : undefined)
  if (!entry) return { status: 'cancelled', alreadyTerminal: true, nextEpoch: 0 }
  const current = entry.record.status
  if (current === 'completed' || current === 'errored' || current === 'cancelled' || current === 'compensating') {
    return { status: current, alreadyTerminal: true, nextEpoch: entry.epoch }
  }
  const nowMs = Date.now()
  entry.epoch += 1
  entry.expiresAtMs = nowMs + ttlMs
  entry.record = {
    ...entry.record,
    status: 'cancelled',
    epoch: entry.epoch,
    error: 'Cancelled by caller',
    updatedAt: new Date(nowMs).toISOString()
  }
  return { status: 'cancelled', alreadyTerminal: false, nextEpoch: entry.epoch }
}

export const runInMemoryDispatch = async <O>(opts: {
  taskId: string
  workflowName: string
  userId: EntryId
  userRole: DbRole
  ttlMs: number
  wait: boolean
  run: () => Promise<O>
  classifyError?: (err: unknown) => { nonRetryable?: boolean; errorCode?: string }
  onForbidden: () => never
  onCancelled: () => never
}): Promise<O> => {
  const initRes = initOrReuseInMemoryTask(
    opts.taskId, opts.workflowName, opts.userId, opts.userRole, opts.ttlMs, opts.onForbidden
  )
  if (initRes.settled) return opts.wait ? (initRes.response as O) : ({ taskId: opts.taskId } as unknown as O)
  if (!initRes.shouldDispatch) {
    if (!opts.wait) return { taskId: opts.taskId } as unknown as O
    if (initRes.entry.inFlight) return (await initRes.entry.inFlight) as O
    if (initRes.entry.record.status === 'cancelled') opts.onCancelled()
    return initRes.entry.record.response as O
  }
  const execute = async (): Promise<O> => {
    try {
      const out = await opts.run()
      completeInMemoryTask(initRes.entry, out, opts.ttlMs)
      if (initRes.entry.record.status === 'cancelled') opts.onCancelled()
      return out
    } catch (err) {
      failInMemoryTask(initRes.entry, err instanceof Error ? err.message : String(err), opts.ttlMs, opts.classifyError?.(err))
      if (initRes.entry.record.status === 'cancelled') opts.onCancelled()
      throw err
    } finally {
      initRes.entry.inFlight = undefined
    }
  }
  const promise = Promise.resolve().then(execute)
  initRes.entry.inFlight = promise
  if (!opts.wait) {
    void promise.catch(() => {})
    return { taskId: opts.taskId } as unknown as O
  }
  return promise
}

export const clearInMemoryTasks = (): void => {
  memoryTasks.clear()
}
