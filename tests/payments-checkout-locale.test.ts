import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { after, before, describe, test } from 'node:test'
import { Corge, corge } from '../src/index'
import { createCheckoutInput, createPaymentLinkInput, registerPlans, subscribeInput } from '../src/payments/schema'

interface CapturedRequest {
  method: string
  url: string
  body: string
}

const createInMemoryClient = (env: Record<string, string>) => {
  const store = new Map<string, Map<string, Record<string, unknown>>>()
  const col = (name: string) => {
    if (!store.has(name)) store.set(name, new Map())
    return store.get(name)!
  }
  const makeRef = (name: string, id: string) => ({
    id,
    get: async () => {
      const data = col(name).get(id)
      return { exists: Boolean(data), id, data: () => (data ? { ...data } : undefined) }
    },
    set: async (data: Record<string, unknown>, opts?: { merge?: boolean }) => {
      const cur = opts?.merge ? (col(name).get(id) ?? {}) : {}
      col(name).set(id, { ...cur, ...data })
    }
  })
  const fakeFirestore = {
    collection: (name: string) => ({ doc: (id: string) => makeRef(name, id) }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        get: (ref: { get: () => Promise<unknown> }) => ref.get(),
        set: (ref: { set: (d: Record<string, unknown>, o?: { merge?: boolean }) => Promise<void> }, d: Record<string, unknown>, o?: { merge?: boolean }) =>
          void ref.set(d, o)
      })
  }
  const client = new Corge({
    env: { ...corge.env, ...env, isDev: true },
    userId: 'user_locale_1',
    role: 'user'
  })
  client.db.firestore = (() => fakeFirestore) as unknown as typeof client.db.firestore
  client.db.read = (async (collection: string, id: string) => {
    const data = col(collection).get(id)
    return data ? { ...data } : undefined
  }) as unknown as typeof client.db.read
  client.db.update = (async (collection: string, id: string, patch: Record<string, unknown>) => {
    const cur = col(collection).get(id) ?? {}
    col(collection).set(id, { ...cur, ...patch })
  }) as unknown as typeof client.db.update
  return client
}

describe('payments checkout locale forwarding', () => {
  let server: Server
  let mockUrl = ''
  const captured: CapturedRequest[] = []

  before(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const body = Buffer.concat(chunks).toString('utf8')
      const url = req.url ?? '/'
      captured.push({ method: req.method ?? 'GET', url, body })

      res.setHeader('content-type', 'application/json')
      if (url === '/paddle/customers') {
        res.end(JSON.stringify({ data: { id: 'ctm_pdl_locale' } }))
        return
      }
      if (url === '/paddle/transactions') {
        res.end(JSON.stringify({ data: { id: 'txn_pdl_locale', checkout: { url: 'https://pay.paddle.test/checkout?_ptxn=txn_pdl_locale' } } }))
        return
      }
      if (url === '/dodo/customers') {
        res.end(JSON.stringify({ customer_id: 'cus_dodo_locale' }))
        return
      }
      if (url === '/dodo/checkouts') {
        res.end(JSON.stringify({ checkout_id: 'chk_dodo_locale', checkout_url: 'https://pay.dodo.test/chk_dodo_locale' }))
        return
      }
      if (url === '/stripe/customers') {
        res.end(JSON.stringify({ id: 'cus_stripe_locale' }))
        return
      }
      if (url === '/stripe/checkout/sessions') {
        res.end(JSON.stringify({ id: 'cs_stripe_locale', url: 'https://pay.stripe.test/cs_stripe_locale' }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ error: 'unexpected route' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    mockUrl = `http://127.0.0.1:${addr.port}`

    corge.define.config({
      payments: {
        enabled: true,
        provider: 'paddle',
        fallbackProviders: [],
        stripe: { baseUrl: `${mockUrl}/stripe` },
        dodo: { liveBaseUrl: `${mockUrl}/dodo`, testBaseUrl: `${mockUrl}/dodo` },
        paddle: { liveBaseUrl: `${mockUrl}/paddle`, testBaseUrl: `${mockUrl}/paddle`, taxCategory: 'saas' }
      }
    })
    registerPlans({
      pro: { name: 'Pro', interval: 'month', amount: 600, currency: 'usd' }
    }, true)
  })

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  test('validates locale format on checkout, paymentLink, and subscribe schemas', () => {
    assert.equal(createCheckoutInput.safeParse({ plan: 'pro', locale: 'de' }).success, true)
    assert.equal(createCheckoutInput.safeParse({ plan: 'pro', locale: 'es-ES' }).success, true)
    assert.equal(createPaymentLinkInput.safeParse({ plan: 'pro', locale: 'ar' }).success, true)
    assert.equal(subscribeInput.safeParse({ plan: 'pro', locale: 'he' }).success, true)

    assert.equal(createCheckoutInput.safeParse({ plan: 'pro', locale: 'x' }).success, false)
    assert.equal(createCheckoutInput.safeParse({ plan: 'pro', locale: 'en&foo=bar' }).success, false)
  })

  test('forwards locale to Paddle customer and checkout URL', async () => {
    captured.length = 0
    const client = createInMemoryClient({ PADDLE_SANDBOX_API_KEY: 'pdl_test_key' })
    const res = await client.payments.subscribe({ plan: 'pro', locale: 'de' }, { provider: 'paddle' })

    assert.equal(res.provider, 'paddle')
    assert.equal(res.checkoutUrl, 'https://pay.paddle.test/checkout?_ptxn=txn_pdl_locale&locale=de')
    const custReq = captured.find((r) => r.url === '/paddle/customers')
    assert.ok(custReq)
    assert.equal(JSON.parse(custReq.body).locale, 'de')
  })

  test('forwards locale to Dodo customization.force_language', async () => {
    captured.length = 0
    const client = createInMemoryClient({ DODO_SANDBOX_API_KEY: 'dodo_test_key' })
    const res = await client.payments.createCheckout({ plan: 'pro', locale: 'es' }, { provider: 'dodo' })

    assert.equal(res.provider, 'dodo')
    const chkReq = captured.find((r) => r.url === '/dodo/checkouts')
    assert.ok(chkReq)
    assert.deepEqual(JSON.parse(chkReq.body).customization, { force_language: 'es' })
  })

  test('forwards locale to Stripe checkout sessions for both checkout and subscribe fallback', async () => {
    captured.length = 0
    const client = createInMemoryClient({ STRIPE_SANDBOX_API_KEY: 'sk_test_key' })
    await client.payments.createCheckout({ plan: 'pro', locale: 'he' }, { provider: 'stripe' })
    await client.payments.subscribe({ plan: 'pro', locale: 'ar' }, { provider: 'stripe' })

    const sessions = captured.filter((r) => r.url === '/stripe/checkout/sessions')
    assert.equal(sessions.length, 2)
    assert.equal(new URLSearchParams(sessions[0]!.body).get('locale'), 'he')
    assert.equal(new URLSearchParams(sessions[1]!.body).get('locale'), 'ar')
  })

  test('accepts locale in synthetic dev mode without provider keys', async () => {
    const client = createInMemoryClient({})
    const res = await client.payments.createCheckout({ plan: 'pro', locale: 'es' }, { provider: 'paddle' })
    assert.equal(res.provider, 'paddle')
    assert.match(res.checkoutId, /^chk_dev_/)
  })
})
