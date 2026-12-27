import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { corge } from '../src/index'

describe('corge.webhooks.verifyHmac with Context, Request, Headers, and plain header maps', () => {
  const tsSpec = {
    preset: 'timestamp-body' as const,
    secret: 'test-webhook-secret',
    toleranceSeconds: 300
  }

  const canonicalSpec = {
    preset: 'canonical-request' as const,
    secret: 'canonical-secret',
    toleranceSeconds: 300
  }

  test('verifies timestamp-body preset from plain header record, Headers, and Web Request', () => {
    const rawBody = JSON.stringify({ event: 'invoice.approved', amountCents: 1845000 })
    const url = 'https://example.com/hook'
    const signed = corge.webhooks.signRequest(url, 'POST', rawBody, tsSpec)

    assert.equal(corge.webhooks.verifyHmac(signed, rawBody, tsSpec).valid, true)
    assert.equal(corge.webhooks.verifyHmac(new Headers(signed), rawBody, tsSpec).valid, true)
    assert.equal(
      corge.webhooks.verifyHmac(new Request(url, { method: 'POST', headers: signed }), rawBody, tsSpec).valid,
      true
    )
  })

  test('auto-extracts method and url from Web Request for canonical-request preset', () => {
    const url = 'https://example.com/api/hooks/orders?env=prod'
    const rawBody = JSON.stringify({ ok: true })
    const signed = corge.webhooks.signRequest(url, 'POST', rawBody, canonicalSpec)

    const validReq = new Request(url, { method: 'POST', headers: signed })
    assert.equal(corge.webhooks.verifyHmac(validReq, rawBody, canonicalSpec).valid, true)

    const wrongMethodReq = new Request(url, { method: 'PUT', headers: signed })
    assert.equal(corge.webhooks.verifyHmac(wrongMethodReq, rawBody, canonicalSpec).reason, 'INVALID_SIGNATURE')

    const wrongUrlReq = new Request('https://example.com/api/hooks/other?env=prod', { method: 'POST', headers: signed })
    assert.equal(corge.webhooks.verifyHmac(wrongUrlReq, rawBody, canonicalSpec).reason, 'INVALID_SIGNATURE')
  })

  test('fails closed with MISSING_REQUEST_META when bare Headers or Record omit method/url on canonical-request', () => {
    const url = 'https://example.com/hook?a=1'
    const rawBody = JSON.stringify({ ok: true })
    const signed = corge.webhooks.signRequest(url, 'POST', rawBody, canonicalSpec)

    assert.deepEqual(corge.webhooks.verifyHmac(signed, rawBody, canonicalSpec), {
      valid: false,
      reason: 'MISSING_REQUEST_META'
    })
    assert.deepEqual(corge.webhooks.verifyHmac(new Headers(signed), rawBody, canonicalSpec, { method: 'POST' }), {
      valid: false,
      reason: 'MISSING_REQUEST_META'
    })
    assert.deepEqual(corge.webhooks.verifyHmac(signed, rawBody, canonicalSpec, { url }), {
      valid: false,
      reason: 'MISSING_REQUEST_META'
    })

    // Succeeds when explicit method and url are supplied
    assert.equal(corge.webhooks.verifyHmac(signed, rawBody, canonicalSpec, { method: 'POST', url }).valid, true)
    assert.equal(corge.webhooks.verifyHmac(new Headers(signed), rawBody, canonicalSpec, { method: 'POST', url }).valid, true)
    assert.equal(corge.webhooks.verifyHmac(signed, rawBody, canonicalSpec, { method: 'PUT', url }).reason, 'INVALID_SIGNATURE')
  })

  test('treats a plain header map containing a req header as a header record and supports Node IncomingHttpHeaders arrays', () => {
    const rawBody = JSON.stringify({ event: 'invoice.approved' })
    const signed = corge.webhooks.signRequest('https://example.com/hook', 'POST', rawBody, tsSpec)
    assert.equal(corge.webhooks.verifyHmac({ ...signed, req: 'not-a-context' }, rawBody, tsSpec).valid, true)

    const nodeHeaders: Record<string, string | string[] | undefined> = Object.fromEntries(
      Object.entries(signed).map(([k, v]) => [k.toLowerCase(), [v]])
    )
    assert.equal(corge.webhooks.verifyHmac(nodeHeaders, rawBody, tsSpec).valid, true)
    assert.deepEqual(corge.webhooks.verifyHmac(signed, rawBody, canonicalSpec, { method: 'POST', url: 'http://[bad' }), {
      valid: false,
      reason: 'MISSING_REQUEST_META'
    })
  })

  test('preserves Hono Context verification inside a live Corge route', async () => {
    const { devApp } = corge.createApp({
      routes: corge.define.routes({
        'hook-check': corge.define.route({
          method: 'POST',
          path: '/hook-check',
          auth: 'public',
          rawBody: true,
          handler: ({ c, rawBody }) => corge.webhooks.verifyHmac(c, rawBody ?? '', canonicalSpec)
        })
      })
    })

    const rawBody = JSON.stringify({ id: 'evt_1' })
    const signed = corge.webhooks.signRequest('http://localhost/api/hook-check?x=1', 'POST', rawBody, canonicalSpec)
    const res = await devApp.request('/api/hook-check?x=1', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signed },
      body: rawBody
    })
    assert.equal(res.status, 200)
    assert.equal(((await res.json()) as { valid: boolean }).valid, true)
  })
})
