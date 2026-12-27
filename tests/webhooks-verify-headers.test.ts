import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { corge } from '../src/index'

describe('corge.webhooks.verifyHmac with Headers and plain header records', () => {
  const tsSpec = {
    preset: 'timestamp-body' as const,
    secret: 'test-webhook-secret',
    toleranceSeconds: 300
  }

  test('verifies a signed payload from a plain header record and Headers instance', () => {
    const rawBody = JSON.stringify({ event: 'invoice.approved', amountCents: 1845000 })
    const signed = corge.webhooks.signRequest('https://example.com/hook', 'POST', rawBody, tsSpec)

    assert.equal(corge.webhooks.verifyHmac(signed, rawBody, tsSpec).valid, true)
    assert.equal(corge.webhooks.verifyHmac(new Headers(signed), rawBody, tsSpec).valid, true)
  })

  test('supports canonical-request preset with explicit method and url', () => {
    const canonicalSpec = {
      preset: 'canonical-request' as const,
      secret: 'canonical-secret',
      toleranceSeconds: 300
    }
    const url = 'https://example.com/hook?a=1'
    const rawBody = JSON.stringify({ ok: true })
    const signed = corge.webhooks.signRequest(url, 'POST', rawBody, canonicalSpec)

    assert.equal(
      corge.webhooks.verifyHmac(signed, rawBody, canonicalSpec, { method: 'POST', url }).valid,
      true
    )
    assert.equal(
      corge.webhooks.verifyHmac(signed, rawBody, canonicalSpec, { method: 'PUT', url }).valid,
      false
    )
  })

  test('treats a plain header map containing a req header as a header record', () => {
    const rawBody = JSON.stringify({ event: 'invoice.approved' })
    const signed = corge.webhooks.signRequest('https://example.com/hook', 'POST', rawBody, tsSpec)
    assert.equal(corge.webhooks.verifyHmac({ ...signed, req: 'not-a-context' }, rawBody, tsSpec).valid, true)
  })
})
