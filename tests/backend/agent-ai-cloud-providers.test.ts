// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentAiFacade } from '../../packages/agent/src/services/ai-facade.js'

let facade: AgentAiFacade

function json(payload: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(payload), {
    ...init,
    headers: { 'content-type': 'application/json', ...(init.headers || {}) },
  })
}

beforeEach(() => { facade = new AgentAiFacade() })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('cloud AI providers', () => {
  it.each([
    ['openai', 'openai', 'https://api.openai.com/v1/models', { data: [{ id: 'gpt-5' }] }],
    ['claude', 'claude', 'https://api.anthropic.com/v1/models', { data: [{ id: 'claude-sonnet' }] }],
    ['anthropic', 'claude', 'https://api.anthropic.com/v1/models', { data: [{ id: 'claude-sonnet' }] }],
    ['openrouter', 'openrouter', 'https://openrouter.ai/api/v1/models/user?limit=100&offset=0', { data: [{ id: 'openai/gpt-4.1-mini' }] }],
  ])('lists models via the fixed %s endpoint', async (alias, _provider, expectedUrl, payload) => {
    const fetchMock = vi.fn().mockResolvedValue(json(payload))
    vi.stubGlobal('fetch', fetchMock)

    const result = await facade.listModels({ provider: alias, key: `${alias}-key` })
    expect(result).toEqual({ ok: true, models: [alias === 'claude' || alias === 'anthropic' ? 'claude-sonnet' : alias === 'openrouter' ? 'openai/gpt-4.1-mini' : 'gpt-5'] })
    expect(fetchMock.mock.calls[0][0]).toBe(expectedUrl)
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' })
  })

  it('uses only the matching credential header for every cloud provider', async () => {
    const cases = [
      { provider: 'openai', key: 'openai-secret', header: 'Authorization', value: 'Bearer openai-secret' },
      { provider: 'claude', key: 'claude-secret', header: 'x-api-key', value: 'claude-secret' },
      { provider: 'openrouter', key: 'openrouter-secret', header: 'Authorization', value: 'Bearer openrouter-secret' },
    ]
    for (const entry of cases) {
      const fetchMock = vi.fn().mockResolvedValue(json({ data: [] }))
      vi.stubGlobal('fetch', fetchMock)
      await facade.listModels({ provider: entry.provider, key: entry.key })
      const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>
      expect(headers[entry.header]).toBe(entry.value)
      for (const secret of cases.map((candidate) => candidate.key).filter((key) => key !== entry.key)) {
        expect(JSON.stringify(headers)).not.toContain(secret)
      }
      vi.unstubAllGlobals()
    }
  })

  it('runs non-streaming inference and normalizes provider usage', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ output: [{ content: [{ type: 'output_text', text: 'openai ' }, { type: 'output_text', text: 'answer' }] }], usage: { input_tokens: 2, output_tokens: 3, total_tokens: 1 } }))
      .mockResolvedValueOnce(json({ content: [{ type: 'text', text: 'claude answer' }], usage: { input_tokens: 4, cache_creation_input_tokens: 2, cache_read_input_tokens: 1, output_tokens: 5 } }))
      .mockResolvedValueOnce(json({ choices: [{ message: { content: 'router answer' } }], usage: { prompt_tokens: 6, completion_tokens: 7, total_tokens: 13 } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(facade.chat([{ role: 'system', content: 'be concise' }, { role: 'user', content: 'hello' }], {
      provider: 'openai', key: 'openai-key', model: 'gpt-5', maxOutputTokens: 77,
    })).resolves.toEqual({ ok: true, message: 'openai answer', usage: { inputTokens: 2, outputTokens: 3, reasoningTokens: 0, totalTokens: 5, source: 'reported' } })
    await expect(facade.chat([{ role: 'user', content: 'hello' }], {
      provider: 'anthropic', key: 'claude-key', model: 'claude-sonnet', systemInstructions: 'review', maxOutputTokens: 88,
    })).resolves.toEqual({ ok: true, message: 'claude answer', usage: { inputTokens: 7, outputTokens: 5, reasoningTokens: 0, totalTokens: 12, source: 'reported' } })
    await expect(facade.chat([{ role: 'user', content: 'hello' }], {
      provider: 'openrouter', key: 'router-key', model: 'openai/gpt-4.1-mini', systemInstructions: 'ground rules', maxOutputTokens: 99,
    })).resolves.toEqual({ ok: true, message: 'router answer', usage: { inputTokens: 6, outputTokens: 7, reasoningTokens: 0, totalTokens: 13, source: 'reported' } })

    expect(fetchMock.mock.calls[0][0]).toBe('https://api.openai.com/v1/responses')
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({ store: false, instructions: 'be concise', max_output_tokens: 77 })
    expect(fetchMock.mock.calls[1][0]).toBe('https://api.anthropic.com/v1/messages')
    expect(JSON.parse(String(fetchMock.mock.calls[1][1].body))).toMatchObject({ system: 'review', max_tokens: 88, stream: false })
    expect(fetchMock.mock.calls[2][0]).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(JSON.parse(String(fetchMock.mock.calls[2][1].body))).toMatchObject({ model: 'openai/gpt-4.1-mini', max_tokens: 99, stream: false })
    expect(JSON.parse(String(fetchMock.mock.calls[2][1].body))).toHaveProperty('messages', [{ role: 'system', content: 'ground rules' }, { role: 'user', content: 'hello' }])
  })

  it('requires the canonical OpenAI output-text shape and excludes unsafe usage values', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ output: [{ content: [{ output_text: 'legacy-shaped text' }] }] }))
      .mockResolvedValueOnce(json({ output: [{ content: [{ type: 'output_text', text: 'safe answer' }] }], usage: { input_tokens: '2', output_tokens: 3, total_tokens: 5 } }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(facade.chat([{ role: 'user', content: 'hello' }], { provider: 'openai', key: 'openai-key', model: 'gpt-5' }))
      .resolves.toEqual({ ok: false, error: 'AI provider request failed.' })
    await expect(facade.chat([{ role: 'user', content: 'hello' }], { provider: 'openai', key: 'openai-key', model: 'gpt-5' }))
      .resolves.toEqual({
        ok: true,
        message: 'safe answer',
        usage: { inputTokens: 2, outputTokens: 3, reasoningTokens: 0, totalTokens: 5, source: 'estimated' },
      })
  })

  it('paginates the bounded OpenRouter model list', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json({ data: Array.from({ length: 100 }, (_, index) => ({ id: `vendor/model-${index}` })) }))
      .mockResolvedValueOnce(json({ data: [{ id: 'vendor/final-model' }] }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(facade.listModels({ provider: 'openrouter', key: 'router-key' })).resolves.toMatchObject({ ok: true, models: expect.arrayContaining(['vendor/model-0', 'vendor/final-model']) })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('accepts an exact 300-model OpenRouter catalog after an empty overflow probe', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json({ data: Array.from({ length: 100 }, (_, index) => ({ id: `vendor/model-${index}` })) }))
      .mockResolvedValueOnce(json({ data: Array.from({ length: 100 }, (_, index) => ({ id: `vendor/model-${index + 100}` })) }))
      .mockResolvedValueOnce(json({ data: Array.from({ length: 100 }, (_, index) => ({ id: `vendor/model-${index + 200}` })) }))
      .mockResolvedValueOnce(json({ data: [] }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(facade.listModels({ provider: 'openrouter', key: 'router-key' })).resolves.toMatchObject({ ok: true, models: expect.arrayContaining(['vendor/model-0', 'vendor/model-299']) })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('separates OpenAI reasoning from visible output usage', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(json({
      output: [{ content: [{ type: 'output_text', text: 'answer' }] }],
      usage: {
        input_tokens: 2,
        output_tokens: 8,
        total_tokens: 10,
        output_tokens_details: { reasoning_tokens: 5 },
      },
    })))

    await expect(facade.chat([{ role: 'user', content: 'hello' }], { provider: 'openai', key: 'openai-key', model: 'gpt-5' }))
      .resolves.toEqual({
        ok: true,
        message: 'answer',
        usage: { inputTokens: 2, outputTokens: 3, reasoningTokens: 5, totalTokens: 10, source: 'reported' },
      })
  })

  it('rejects missing keys and does not fetch', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    await expect(facade.listModels({ provider: 'openai' })).resolves.toEqual({ ok: false, error: 'AI provider request failed.' })
    await expect(facade.chat([{ role: 'user', content: 'hello' }], { provider: 'openrouter', model: 'openai/gpt-4.1-mini' }))
      .resolves.toEqual({ ok: false, error: 'AI provider request failed.' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('redacts malformed, non-JSON, oversized and timeout failures', async () => {
    const prompt = 'do not expose this prompt or cloud-key'
    const failures = [
      new Response('<html>', { headers: { 'content-type': 'text/html' } }),
      new Response('{"data":[]}', { headers: { 'content-type': 'application/json', 'content-length': String(600 * 1024) } }),
      new Response('invalid-json', { headers: { 'content-type': 'application/json' } }),
    ]
    for (const response of failures) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response))
      await expect(facade.listModels({ provider: 'openai', key: 'cloud-key' })).resolves.toEqual({ ok: false, error: 'AI provider request failed.' })
      vi.unstubAllGlobals()
    }
    vi.useFakeTimers()
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'AbortError')))
    }))
    vi.stubGlobal('fetch', fetchMock)
    const pending = facade.chat([{ role: 'user', content: prompt }], { provider: 'openai', key: 'cloud-key', model: 'gpt-5' })
    await vi.advanceTimersByTimeAsync(120_000)
    const result = await pending
    expect(result).toEqual({ ok: false, error: 'AI provider request failed.' })
    expect(JSON.stringify(result)).not.toContain(prompt)
    expect(JSON.stringify(result)).not.toContain('cloud-key')
  })
})
