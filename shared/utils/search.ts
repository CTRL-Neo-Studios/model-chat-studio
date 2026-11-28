/** The web search APIs an admin can choose from; one is active at a time. */
export const SEARCH_PROVIDERS = ['tavily', 'exa', 'perplexity'] as const

export type SearchProviderId = typeof SEARCH_PROVIDERS[number]

/** Their names, and where a key is made. */
export const SEARCH_PROVIDER_INFO: Record<SearchProviderId, { name: string, keys: string }> = {
	tavily: { name: 'Tavily', keys: 'https://app.tavily.com' },
	exa: { name: 'Exa', keys: 'https://dashboard.exa.ai/api-keys' },
	perplexity: { name: 'Perplexity', keys: 'https://www.perplexity.ai/account/api/keys' },
}
