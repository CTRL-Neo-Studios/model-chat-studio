import { createError } from 'nuxt/server'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import * as tables from '../../db/schema'
import { openSecret } from '../core/secrets'
import { type Db, getSetting } from '../core/settings'
// Relative, not `#shared`, so this module also loads in `bun test`.
import { SEARCH_PROVIDER_INFO, type SearchProviderId } from '../../../shared/utils/search'

/** One page a search found: what goes back to the model, and what the answer shows. */
export interface WebResult {
	title: string
	url: string
	/** The page's relevant text, cut to `CONTENT_CHARS`. */
	content: string
	published: string | null
}

export interface WebSearch {
	results: WebResult[]
	/** What the search cost; `null` when the provider did not say. */
	costUsd: number | null
}

/** A search that failed, in words for the model and the admin; `status` is the provider's HTTP status. */
export class SearchError extends Error {
	constructor(message: string, readonly status: number) {
		super(message)
	}
}

const TIMEOUT_MS = 15_000
const CONTENT_CHARS = 1500
// ponytail: prices from the pricing pages (2026-11-28); a change in them needs a change here. Exa's cost comes with each response.
const TAVILY_USD_PER_CREDIT = 0.008
const PERPLEXITY_USD_PER_SEARCH = 0.005

const clip = (text: string) => text.length > CONTENT_CHARS ? `${text.slice(0, CONTENT_CHARS)}…` : text

function failure(provider: SearchProviderId, status: number) {
	const name = SEARCH_PROVIDER_INFO[provider].name
	if (status === 401 || status === 403) return new SearchError(`${name} rejected the search key`, status)
	// Exa answers 402 without credit; Tavily 432 over its plan's limit and 433 over its pay-as-you-go limit.
	if (status === 402 || status === 432 || status === 433) return new SearchError(`${name} has no search credit left`, status)
	if (status === 429) return new SearchError(`${name} is limiting searches right now; try again shortly`, status)
	return new SearchError(`${name} answered ${status}`, status)
}

async function call(provider: SearchProviderId, url: string, init: { method?: 'GET' | 'POST', headers: Record<string, string>, body?: unknown }) {
	const response = await fetch(url, {
		method: init.method ?? 'POST',
		headers: { 'Content-Type': 'application/json', ...init.headers },
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	})
	if (!response.ok) throw failure(provider, response.status)
	return await response.json() as unknown
}

const tavilyResponse = z.object({
	results: z.array(z.object({ title: z.string().catch(''), url: z.string(), content: z.string().catch(''), published_date: z.string().nullish() })),
	usage: z.object({ credits: z.number() }).nullish(),
})
const exaResponse = z.object({
	results: z.array(z.object({ title: z.string().nullish(), url: z.string(), highlights: z.array(z.string()).nullish(), text: z.string().nullish(), publishedDate: z.string().nullish() })),
	costDollars: z.object({ total: z.number() }).nullish(),
})
const perplexityResponse = z.object({
	results: z.array(z.object({ title: z.string().catch(''), url: z.string(), snippet: z.string().catch(''), date: z.string().nullish() })),
})

/** A key is good when a search (or Tavily's free usage call) does not answer 401 or 403. */
async function accepts(check: () => Promise<unknown>) {
	try {
		await check()
		return true
	}
	catch (error) {
		if (error instanceof SearchError && (error.status === 401 || error.status === 403)) return false
		throw error
	}
}

/**
 * The search APIs, each a plain `fetch` to its REST endpoint (milestone 19 plan, section 3): one shape for all, the
 * key from the app's settings, the cost of each call.
 */
export const searchProviders: Record<SearchProviderId, {
	search: (apiKey: string, query: string, limit: number) => Promise<WebSearch>
	checkKey: (apiKey: string) => Promise<boolean>
}> = {
	// https://docs.tavily.com/documentation/api-reference/endpoint/search
	tavily: {
		async search(apiKey, query, limit) {
			const body = tavilyResponse.parse(await call('tavily', 'https://api.tavily.com/search', {
				headers: { Authorization: `Bearer ${apiKey}` },
				body: { query, max_results: limit, search_depth: 'basic', include_usage: true },
			}))
			return {
				results: body.results.map(result => ({ title: result.title, url: result.url, content: clip(result.content), published: result.published_date ?? null })),
				costUsd: (body.usage?.credits ?? 1) * TAVILY_USD_PER_CREDIT,
			}
		},
		checkKey: apiKey => accepts(() => call('tavily', 'https://api.tavily.com/usage', { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } })),
	},
	// https://docs.exa.ai/reference/search
	exa: {
		async search(apiKey, query, limit) {
			const body = exaResponse.parse(await call('exa', 'https://api.exa.ai/search', {
				headers: { 'x-api-key': apiKey },
				body: { query, type: 'auto', numResults: limit, contents: { highlights: true } },
			}))
			return {
				results: body.results.map(result => ({ title: result.title ?? '', url: result.url, content: clip(result.highlights?.join(' … ') || result.text || ''), published: result.publishedDate ?? null })),
				costUsd: body.costDollars?.total ?? null,
			}
		},
		checkKey: apiKey => accepts(() => searchProviders.exa.search(apiKey, 'key check', 1)),
	},
	// https://docs.perplexity.ai/api-reference/search-post
	perplexity: {
		async search(apiKey, query, limit) {
			const body = perplexityResponse.parse(await call('perplexity', 'https://api.perplexity.ai/search', {
				headers: { Authorization: `Bearer ${apiKey}` },
				body: { query, max_results: limit },
			}))
			return {
				results: body.results.map(result => ({ title: result.title, url: result.url, content: clip(result.snippet), published: result.date ?? null })),
				costUsd: PERPLEXITY_USD_PER_SEARCH,
			}
		},
		checkKey: apiKey => accepts(() => searchProviders.perplexity.search(apiKey, 'key check', 1)),
	},
}

/** A new key, checked with its provider before it is stored: refused in plain words, or why it could not be checked. */
export async function assertSearchKey(provider: SearchProviderId, apiKey: string) {
	const { name } = SEARCH_PROVIDER_INFO[provider]
	const accepted = await searchProviders[provider].checkKey(apiKey).catch((error) => {
		throw createError({ status: 502, statusText: error instanceof SearchError ? error.message : `Could not reach ${name} to check the key` })
	})
	if (!accepted) throw createError({ status: 400, statusText: `${name} rejected this API key` })
}

/**
 * The chosen provider and the key to use for this member: their own key for it, else the instance key. `null` without
 * a provider or either key.
 */
export async function searchInference(db: Db, userId: string) {
	const { provider, keys } = await getSetting(db, 'webSearch')
	if (!provider) return null
	const [own] = await db.select({ ciphertext: tables.userApiKey.ciphertext }).from(tables.userApiKey)
		.where(and(eq(tables.userApiKey.userId, userId), eq(tables.userApiKey.platform, provider)))
	const sealed = own?.ciphertext ?? keys[provider]
	return sealed ? { provider, apiKey: await openSecret(sealed), byok: !!own } : null
}
