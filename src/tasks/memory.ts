import { randomUUID } from 'node:crypto'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AppBindings, DbRole } from '../config'
import type { EntryId } from '../db'
import type { CallerAuthInfo, RouteMode } from '../router'
import type { ErrorsService, HttpErrorOptions } from '../utils'
import {
  TaskWaitDetachedSignal, type ActiveTaskExecution, type CreateStepRunnerOptions, type StepRunner,
  type TaskProgressUpdate, type TaskStatus, type TaskStatusRecord, type WorkflowContext
} from './schema'
import { drainStepCommitHooks, isTaskYieldSignal } from './utils'

const MAX_IN_MEMORY_TASKS = 1000
const STANDARD_ERROR_KEYS = new Set(['error', 'message', 'status', 'code'])

export interface TaskErrorMeta {
  error: string
  nonRetryable: boolean
  errorStatus?: number
  errorCode?: string
  errorBody?: Record<string, unknown>
}

interface InMemoryTaskEntry {
  record: TaskStatusRecord<unknown>
  userId: EntryId
  userRole: DbRole
  epoch: number
  expiresAtMs: number
  inFlight?: Promise<unknown>
}

const memoryTasks = new Map<string, InMemoryTaskEntry>()
const memKey = (taskId: string, isDev = false): string => `${isDev ? 'd' : 'p'}:${taskId}`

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

export const extractTaskErrorMeta = (err: unknown, errors: ErrorsService): TaskErrorMeta => {
  if (errors.isCorgeHttpException(err)) {
    const extraEntries = Object.entries(err.body).filter(([k, v]) => !STANDARD_ERROR_KEYS.has(k) && v !== undefined)
    if (err.status === 502 && err.code === 'WORKFLOW_ERROR' && extraEntries.length === 0) {
      return { error: err.message, nonRetryable: false }
    }
    const nonRetryable = err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429
    return {
      error: err.message,
      nonRetryable,
      errorStatus: err.status,
      ...(err.code ? { errorCode: err.code } : {}),
      ...(extraEntries.length > 0 ? { errorBody: Object.fromEntries(extraEntries) } : {})
    }
  }
  if (errors.isNonRetryableError(err)) {
    const code = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined
    return {
      error: err instanceof Error ? err.message : String(err),
      nonRetryable: true,
      errorStatus: 400,
      errorCode: code ?? 'NON_RETRYABLE_ERROR'
    }
  }
  return { error: err instanceof Error ? err.message : String(err), nonRetryable: false }
}

export const rethrowTaskError = (
  errors: ErrorsService,
  rec: {
    error?: string
    nonRetryable?: boolean
    errorStatus?: number
    errorCode?: string
    errorBody?: Record<string, unknown>
  }
): never => {
  const msg = rec.error ?? 'Workflow task failed'
  if (typeof rec.errorStatus === 'number' && rec.errorStatus >= 400 && rec.errorStatus < 600) {
    const opts: HttpErrorOptions = {}
    if (rec.errorBody && typeof rec.errorBody === 'object') {
      const { details, retryAfterMs, ...extra } = rec.errorBody
      if (details !== undefined) opts.details = details
      if (typeof retryAfterMs === 'number') opts.retryAfterMs = retryAfterMs
      if (Object.keys(extra).length > 0) opts.extra = extra
    }
    return errors.httpError(
      rec.errorStatus as ContentfulStatusCode,
      msg,
      rec.errorCode,
      Object.keys(opts).length > 0 ? opts : undefined
    )
  }
  if (rec.nonRetryable) return errors.httpError(400, msg, rec.errorCode ?? 'NON_RETRYABLE_ERROR')
  return errors.httpError(502, msg, 'WORKFLOW_ERROR')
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
  onForbidden: () => never,
  isDev = false
):
  | { settled: true; response: unknown }
  | { settled: false; shouldDispatch: boolean; entry: InMemoryTaskEntry } => {
  const nowMs = Date.now()
  pruneInMemoryTasks(nowMs)
  const key = memKey(taskId, isDev)
  const existing = memoryTasks.get(key)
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
  memoryTasks.set(key, entry)
  return { settled: false, shouldDispatch: true, entry }
}

export const updateInMemoryTaskProgress = (
  entry: InMemoryTaskEntry,
  progress: TaskProgressUpdate,
  isDev = false
): void => {
  const key = memKey(entry.record.taskId, isDev)
  if (memoryTasks.get(key) !== entry || entry.record.status !== 'running') return
  entry.record = { ...entry.record, progress, updatedAt: new Date().toISOString() }
}

export const completeInMemoryTask = (
  entry: InMemoryTaskEntry,
  response: unknown,
  ttlMs: number,
  isDev = false
): void => {
  const key = memKey(entry.record.taskId, isDev)
  if (memoryTasks.get(key) !== entry || entry.record.status === 'cancelled') return
  const nowMs = Date.now()
  entry.expiresAtMs = nowMs + ttlMs
  entry.record = { ...entry.record, status: 'completed', response, updatedAt: new Date(nowMs).toISOString() }
}

export const failInMemoryTask = (
  entry: InMemoryTaskEntry,
  meta: TaskErrorMeta,
  ttlMs: number,
  isDev = false
): void => {
  const key = memKey(entry.record.taskId, isDev)
  if (memoryTasks.get(key) !== entry || entry.record.status === 'cancelled') return
  const nowMs = Date.now()
  entry.expiresAtMs = nowMs + ttlMs
  entry.record = {
    ...entry.record,
    status: 'errored',
    error: meta.error,
    ...(meta.nonRetryable ? { nonRetryable: true } : {}),
    ...(meta.errorStatus !== undefined ? { errorStatus: meta.errorStatus } : {}),
    ...(meta.errorCode ? { errorCode: meta.errorCode } : {}),
    ...(meta.errorBody ? { errorBody: meta.errorBody } : {}),
    updatedAt: new Date(nowMs).toISOString()
  }
}

export const getInMemoryTask = (taskId: string, isDev = false): TaskStatusRecord<unknown> | undefined => {
  pruneInMemoryTasks()
  const entry = memoryTasks.get(memKey(taskId, isDev))
  return entry ? { ...entry.record } : undefined
}

export const cancelInMemoryTask = (
  taskId: string,
  ttlMs: number,
  assertOwner: (data: Record<string, unknown> | undefined) => void,
  isDev = false
): { status: TaskStatus; alreadyTerminal: boolean; nextEpoch: number } => {
  pruneInMemoryTasks()
  const entry = memoryTasks.get(memKey(taskId, isDev))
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

const awaitInMemoryWait = <O>(
  promise: Promise<O>,
  taskId: string,
  signal?: AbortSignal,
  maxWaitMs?: number
): Promise<O> => {
  const hasDetach = typeof maxWaitMs === 'number' && maxWaitMs > 0
  if (!signal && !hasDetach) return promise
  void promise.catch(() => {})
  return new Promise<O>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const finishResolve = (val: O) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }
    const finishReject = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onAbort = () => finishReject(signal?.reason ?? new Error(`Task wait aborted: ${taskId}`))
    if (signal?.aborted) return onAbort()
    signal?.addEventListener('abort', onAbort, { once: true })
    if (hasDetach) {
      timer = setTimeout(() => finishReject(new TaskWaitDetachedSignal(taskId)), maxWaitMs)
      timer.unref?.()
    }
    promise.then(finishResolve, finishReject)
  })
}

export const runInMemoryDispatch = async <O>(opts: {
  taskId: string
  workflowName: string
  userId: EntryId
  userRole: DbRole
  isDev: boolean
  ttlMs: number
  wait: boolean
  maxWaitMs?: number
  signal?: AbortSignal
  run: (ctx: { epoch: number; onProgress: (u: TaskProgressUpdate) => void }) => Promise<O>
  classifyError: (err: unknown) => TaskErrorMeta
  onForbidden: () => never
  onCancelled: () => never
}): Promise<O> => {
  const initRes = initOrReuseInMemoryTask(
    opts.taskId, opts.workflowName, opts.userId, opts.userRole, opts.ttlMs, opts.onForbidden, opts.isDev
  )
  if (initRes.settled) return opts.wait ? (initRes.response as O) : ({ taskId: opts.taskId } as unknown as O)
  if (!initRes.shouldDispatch) {
    if (!opts.wait) return { taskId: opts.taskId } as unknown as O
    if (initRes.entry.inFlight) {
      return awaitInMemoryWait(initRes.entry.inFlight as Promise<O>, opts.taskId, opts.signal, opts.maxWaitMs)
    }
    if (initRes.entry.record.status === 'cancelled') opts.onCancelled()
    return initRes.entry.record.response as O
  }
  const onProgress = (u: TaskProgressUpdate) => updateInMemoryTaskProgress(initRes.entry, u, opts.isDev)
  const execute = async (): Promise<O> => {
    try {
      const out = await opts.run({ epoch: initRes.entry.epoch, onProgress })
      completeInMemoryTask(initRes.entry, out, opts.ttlMs, opts.isDev)
      if (initRes.entry.record.status === 'cancelled') opts.onCancelled()
      return out
    } catch (err) {
      failInMemoryTask(initRes.entry, opts.classifyError(err), opts.ttlMs, opts.isDev)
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
  return awaitInMemoryWait(promise, opts.taskId, opts.signal, opts.maxWaitMs)
}

export const runInlineWorkflowLoop = async <I, O>(opts: {
  workflowName: string; mode: RouteMode; deadline: number; env: AppBindings; userId: EntryId; userRole: DbRole
  fn: (input: I, step: StepRunner) => Promise<O>; params: I; errors: ErrorsService
  createStepRunner: (mode: RouteMode, o: CreateStepRunnerOptions) => StepRunner
  runInOwnerContext: <T>(
    ctx: { wfCtx: WorkflowContext; step: StepRunner; env: AppBindings; userId: EntryId; userRole: DbRole; callerAuth?: CallerAuthInfo },
    fn: () => Promise<T>
  ) => Promise<T>
  registerActive: (exec: ActiveTaskExecution, isDev: boolean) => void
  unregisterActive: (taskId: string, step: StepRunner, isDev: boolean) => void
  signal?: AbortSignal; taskId?: string; claimedEpoch?: number; callerAuth?: CallerAuthInfo
  onProgress?: (u: TaskProgressUpdate) => void
}): Promise<O> => {
  const isDev = Boolean(opts.env.isDev)
  const taskId = opts.taskId ?? 'inline'
  const claimedEpoch = opts.claimedEpoch ?? 0
  const { controller, dispose } = createLinkedAbortController(opts.signal)
  let currentParams = opts.params
  try {
    for (let continuations = 0; ; continuations++) {
      const now = Date.now()
      const wfCtx: WorkflowContext = {
        taskId, workflowName: opts.workflowName, attempt: 1, startedAt: now,
        deadlineMs: now + opts.deadline * 1000, signal: controller.signal
      }
      const step = opts.createStepRunner(opts.mode, {
        isDev, workflowContext: wfCtx, canYield: false, claimedEpoch, abortController: controller,
        ...(opts.onProgress ? { onProgress: opts.onProgress } : {})
      })
      const ownerCtx = {
        wfCtx, step, env: opts.env, userId: opts.userId, userRole: opts.userRole,
        ...(opts.callerAuth ? { callerAuth: opts.callerAuth } : {})
      }
      if (taskId !== 'inline') {
        opts.registerActive({ taskId, step, controller, claimedEpoch, env: opts.env, userId: opts.userId, userRole: opts.userRole, wfCtx }, isDev)
      }
      try {
        const result = await opts.runInOwnerContext(ownerCtx, () => opts.fn(currentParams, step))
        if (controller.signal.aborted && opts.errors.isStaleWorkerEpochError(controller.signal.reason)) {
          await opts.runInOwnerContext(ownerCtx, () => step.compensate())
          throw controller.signal.reason
        }
        await opts.runInOwnerContext(ownerCtx, () => drainStepCommitHooks(step))
        return result
      } catch (err) {
        if (isTaskYieldSignal(err) && err.reason === 'continue_as_new') {
          if (controller.signal.aborted && opts.errors.isStaleWorkerEpochError(controller.signal.reason)) {
            await opts.runInOwnerContext(ownerCtx, () => step.compensate())
            throw controller.signal.reason
          }
          if (continuations >= 50) return opts.errors.httpError(502, `Exceeded inline continueAsNew limit on ${taskId}`, 'WORKFLOW_ERROR')
          await opts.runInOwnerContext(ownerCtx, () => drainStepCommitHooks(step))
          currentParams = (err.meta.newInput ?? {}) as I
          continue
        }
        await opts.runInOwnerContext(ownerCtx, () => step.compensate())
        if (opts.errors.isCorgeHttpException(err)) throw err
        if (err instanceof opts.errors.NonRetryableError) {
          return opts.errors.httpError(400, err.message, err.code ?? 'NON_RETRYABLE_ERROR')
        }
        return opts.errors.httpError(502, err instanceof Error ? err.message : String(err), 'WORKFLOW_ERROR')
      } finally {
        if (taskId !== 'inline') opts.unregisterActive(taskId, step, isDev)
      }
    }
  } finally {
    dispose()
  }
}

export const clearInMemoryTasks = (): void => {
  memoryTasks.clear()
}
