import { afterEach, expect, test } from 'bun:test'
import { searchProviders } from '../server/utils/search/providers'

const realFetch = globalThis.fetch
afterEach(() => {
	globalThis.fetch = realFetch
})

/** Answers every call with `status` and `body`, and keeps what was asked. */
function stubFetch(status: number, body: unknown) {
	const calls: { url: string, method: string, headers: Record<string, string>, body: unknown }[] = []
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		calls.push({ url, method: init.method ?? 'GET', headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(init.body as string) : undefined })
		return Response.json(body, { status })
	}) as typeof fetch
	return calls
}

const long = 'x'.repeat(2000)

test('Tavily: a basic search with its usage, the content cut to 1,500 characters, credits priced', async () => {
	const calls = stubFetch(200, {
		query: 'Nuxt 4 release date',
		results: [
			{ title: 'Roadmap · Nuxt', url: 'https://nuxt.com/docs/4.x/community/roadmap', content: long, score: 0.9 },
			{ title: 'Nuxt 4.0', url: 'https://example.com/nuxt-4', content: 'Released on 15 July 2025.', score: 0.8, published_date: '2025-07-15' },
		],
		usage: { credits: 1 },
	})
	const found = await searchProviders.tavily.search('tvly-key', 'Nuxt 4 release date', 5)
	expect(calls[0]).toMatchObject({ url: 'https://api.tavily.com/search', method: 'POST', headers: { Authorization: 'Bearer tvly-key' }, body: { query: 'Nuxt 4 release date', max_results: 5, search_depth: 'basic', include_usage: true } })
	expect(found.results.map(result => [result.url, result.content.length, result.published])).toEqual([['https://nuxt.com/docs/4.x/community/roadmap', 1501, null], ['https://example.com/nuxt-4', 25, '2025-07-15']])
	expect(found.costUsd).toBe(0.008)
})

test('Exa: highlights joined as the content, and the cost Exa reports', async () => {
	const calls = stubFetch(200, {
		results: [{ title: 'v4.0.0', url: 'https://github.com/nuxt/nuxt/releases/tag/v4.0.0', publishedDate: '2025-07-15T22:18:32Z', highlights: ['Nuxt 4 is out.', 'Released 15 July.'] }, { title: null, url: 'https://example.com', text: 'Some text' }],
		costDollars: { total: 0.007 },
	})
	const found = await searchProviders.exa.search('exa-key', 'Nuxt 4', 2)
	expect(calls[0]).toMatchObject({ url: 'https://api.exa.ai/search', headers: { 'x-api-key': 'exa-key' }, body: { query: 'Nuxt 4', type: 'auto', numResults: 2, contents: { highlights: true } } })
	expect(found.results).toEqual([
		{ title: 'v4.0.0', url: 'https://github.com/nuxt/nuxt/releases/tag/v4.0.0', content: 'Nuxt 4 is out. … Released 15 July.', published: '2025-07-15T22:18:32Z' },
		{ title: '', url: 'https://example.com', content: 'Some text', published: null },
	])
	expect(found.costUsd).toBe(0.007)
})

test('Perplexity: snippets and dates, priced per search', async () => {
	const calls = stubFetch(200, { id: 'f5b2', results: [{ title: 'Release v4.0.0', url: 'https://github.com/nuxt/nuxt/releases/tag/v4.0.0', snippet: 'v4.0.0 …', date: '2025-07-15', last_updated: '2026-11-19' }] })
	const found = await searchProviders.perplexity.search('pplx-key', 'Nuxt 4', 5)
	expect(calls[0]).toMatchObject({ url: 'https://api.perplexity.ai/search', headers: { Authorization: 'Bearer pplx-key' }, body: { query: 'Nuxt 4', max_results: 5 } })
	expect(found).toEqual({ results: [{ title: 'Release v4.0.0', url: 'https://github.com/nuxt/nuxt/releases/tag/v4.0.0', content: 'v4.0.0 …', published: '2025-07-15' }], costUsd: 0.005 })
})

test('failures in plain words; a key check is false only for a rejected key', async () => {
	stubFetch(401, { detail: { error: 'Unauthorized' } })
	await expect(searchProviders.tavily.search('bad', 'q', 5)).rejects.toThrow('Tavily rejected the search key')
	expect(await searchProviders.tavily.checkKey('bad')).toBe(false)
	expect(await searchProviders.exa.checkKey('bad')).toBe(false)

	stubFetch(432, { detail: { error: 'Plan limit' } })
	await expect(searchProviders.tavily.search('key', 'q', 5)).rejects.toThrow('Tavily has no search credit left')
	stubFetch(402, { error: 'No credits' })
	await expect(searchProviders.exa.search('key', 'q', 5)).rejects.toThrow('Exa has no search credit left')
	// Another failure is not a verdict on the key.
	stubFetch(500, {})
	await expect(searchProviders.perplexity.checkKey('key')).rejects.toThrow('Perplexity answered 500')

	const calls = stubFetch(200, { key: { usage: 3 } })
	expect(await searchProviders.tavily.checkKey('good')).toBe(true)
	expect(calls[0]).toMatchObject({ url: 'https://api.tavily.com/usage', method: 'GET' })
})
