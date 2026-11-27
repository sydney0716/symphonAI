import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'

export const domains = new Set([
  'api.deepseek.com', 'api.moonshot.ai', 'api.moonshot.cn', 'api.anthropic.com',
  'api.openai.com', 'management-api.x.ai', 'api.cloudflare.com', 'openrouter.ai',
])

export const fixtureCredential = () => 'fixture-only-' + randomUUID()

const list = data => ({ data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: false, next_page: null })

async function body(request) {
  let input = ''
  for await (const chunk of request) {
    input += chunk
    if (input.length > 65536) throw new Error('Fixture body is too large.')
  }
  return JSON.parse(input)
}

export async function providers(run, { deepseek = 81.5, moonshot = 45, port = 0 } = {}) {
  if (![deepseek, moonshot].every(Number.isFinite) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Use numeric balances and a valid fixture port.')
  }
  const records = new Map()
  const keyId = 'fixture-anthropic-key'
  const values = {
    deepseek: fixtureCredential(), moonshot: fixtureCredential(), anthropic: fixtureCredential(),
    openai: fixtureCredential(), xai: fixtureCredential(), cloudflare: fixtureCredential(),
  }
  const hint = value => value.slice(0, 13) + '...' + value.slice(-4)
  const time = () => new Date().toISOString()
  const compactDate = () => Math.trunc(Date.now() / 1000) - 86400

  async function dispatch(request) {
    const url = new URL(request.url, 'http://127.0.0.1')
    const [, host, ...segments] = url.pathname.split('/')
    const path = '/' + segments.join('/')
    if (request.method === 'GET') {
      if (host === 'api.deepseek.com' && path === '/user/balance') return { is_available: true, balance_infos: [{ currency: 'USD', total_balance: String(deepseek), granted_balance: '0', topped_up_balance: String(deepseek) }] }
      if (['api.moonshot.ai', 'api.moonshot.cn'].includes(host) && path === '/v1/users/me/balance') return { code: 0, data: { available_balance: moonshot, voucher_balance: 0, cash_balance: moonshot } }
      if (host === 'api.anthropic.com') {
        if (path === '/v1/organizations/api_keys') return list([{ id: keyId, name: 'Fixture Anthropic', partial_key_hint: hint(values.anthropic) }])
        if (path === '/v1/organizations/analytics/cost' && url.searchParams.get('api_key_ids[]') === keyId) {
          return { ...list([{ group: { api_key_id: keyId }, cost: { amount: '420', currency: 'USD' } }]), data_refreshed_at: time() }
        }
        if (path === '/v1/organizations/cost_report') return list([{ starting_at: time(), ending_at: time(), results: [{ amount: '2374', currency: 'USD' }] }])
      }
      if (host === 'api.openai.com') {
        const project = 'fixture-openai-project'
        const key = 'fixture-openai-key'
        if (path === '/v1/organization/projects') return { object: 'list', ...list([{ id: project, name: 'Fixture project' }]) }
        if (path === '/v1/organization/projects/' + project + '/api_keys') {
          return { object: 'list', ...list([{ id: key, name: 'Fixture OpenAI', redacted_value: hint(values.openai) }]) }
        }
        if (path === '/v1/organization/costs') {
          const tagged = url.searchParams.get('api_key_ids[]')
          return { object: 'page', ...list([{ object: 'bucket', start_time: compactDate(), end_time: compactDate() + 86400,
            results: [{ object: 'organization.costs.result', api_key_id: tagged || null, amount: { value: tagged === key ? 3.25 : 100, currency: 'usd' } }] }]) }
        }
      }
      if (host === 'management-api.x.ai' && /^\/auth\/teams\/[^/]+\/api-keys$/.test(path)) {
        return { apiKeys: [{ apiKeyId: 'fixture-xai-key', name: 'Fixture xAI', redactedApiKey: hint(values.xai) }] }
      }
      if (host === 'management-api.x.ai' && /^\/v1\/billing\/teams\/[^/]+\/prepaid\/balance$/.test(path)) {
        return { changes: [{ changeOrigin: 'PURCHASE', topupStatus: 'SUCCEEDED', amount: { val: '-1234' } }], total: { val: '-1234' } }
      }
      if (host === 'openrouter.ai' && path === '/api/v1/models') return { data: [] }
    }
    if (host === 'management-api.x.ai' && request.method === 'POST' && /^\/v1\/billing\/teams\/[^/]+\/usage$/.test(path)) {
      await body(request)
      return { timeSeries: [{ group: ['fixture-xai-key'], dataPoints: [{ timestamp: time(), values: [3.5] }] }] }
    }
    if (host === 'api.cloudflare.com') {
      const response = result => ({ success: true, errors: [], messages: [], result })
      if (path === '/client/v4/zones' && request.method === 'GET') {
        return response(url.searchParams.get('name') === 'fixture.invalid' ? [{ id: 'fixture-zone', name: 'fixture.invalid' }] : [])
      }
      const match = /^\/client\/v4\/zones\/fixture-zone\/dns_records(?:\/([^/]+))?$/.exec(path)
      if (match) {
        if (request.method === 'GET' && !match[1]) return response([...records.values()].filter(row =>
          (!url.searchParams.has('name') || row.name === url.searchParams.get('name')) &&
          (!url.searchParams.has('type') || row.type === url.searchParams.get('type'))))
        if ((request.method === 'POST' && !match[1]) || (request.method === 'PATCH' && records.has(match[1]))) {
          const id = match[1] ?? randomUUID()
          const record = { ...records.get(id), ...await body(request), id }
          records.set(id, record)
          return response(record)
        }
      }
    }
  }

  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json')
    try {
      const result = await dispatch(request)
      response.statusCode = result ? 200 : 404
      response.end(JSON.stringify(result ?? { error: 'Fixture endpoint unavailable.' }))
    } catch {
      response.statusCode = 400
      response.end(JSON.stringify({ error: 'Invalid fixture request.' }))
    }
  })
  run.defer(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  return { origin, credentials: values, fetch: fixtureFetch(origin) }
}

export function fixtureFetch(origin) {
  const original = globalThis.fetch
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const target = origin && domains.has(url.hostname) ? origin + '/' + url.hostname + url.pathname + url.search : url.href
    const local = new URL(target)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(local.hostname) || local.protocol !== 'http:') {
      throw new Error('External HTTP is disabled in the fixture.')
    }
    if (target !== url.href && input instanceof Request) {
      input = new Request(target, input)
    } else if (!(input instanceof Request)) input = target
    return original(input, { ...init, redirect: 'manual' === init?.redirect ? 'manual' : 'error' })
  }
}
