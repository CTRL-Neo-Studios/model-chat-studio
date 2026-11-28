import { tool } from 'ai'
import { z } from 'zod'
// Relative, not `#server`, so this module also loads in `bun test`.
import { assertRateLimit } from '../core/rateLimit'
import type { WebResult } from '../search/providers'

/** Pages one search returns. */
export const SEARCH_RESULTS = 5
/** The most searches one answer may make. */
export const MAX_SEARCHES_PER_ANSWER = 5
/** The most searches a member may make in a minute, across answers. */
export const SEARCHES_PER_MINUTE = 20

/** A search as the answer stores it: what was asked and what was found. */
export interface WebSearchOutput {
	query: string
	results: WebResult[]
}

/** A search that failed, in words fit for the member: the answer's search line shows them as they are. */
export class SearchFailure extends Error {}

/**
 * The `web_search` tool of one answer (milestone 19 plan, section 3): the model decides when to search. At most 5
 * searches in the answer and 20 a minute per member; over either, or when the search fails, the call fails and the
 * model is told why. `search` runs one search on the chosen provider and records its cost.
 */
export function webSearchTool(input: { userId: string, search: (query: string) => Promise<WebResult[]> }) {
	let searched = 0
	return tool({
		description: 'Search the web. Use it for recent events, current facts, and anything you are not sure of. Returns pages with their title, address, date and relevant text; cite the pages you use.',
		inputSchema: z.object({
			query: z.string().min(1).max(400).describe('What to search for, as you would type it into a search engine.'),
		}),
		execute: async ({ query }): Promise<WebSearchOutput> => {
			try {
				if (searched >= MAX_SEARCHES_PER_ANSWER) throw new Error(`At most ${MAX_SEARCHES_PER_ANSWER} searches can be made in one answer.`)
				assertRateLimit(`search:${input.userId}`, SEARCHES_PER_MINUTE, 60_000, 'searches')
				searched++
				return { query, results: await input.search(query) }
			}
			catch (error) {
				throw new SearchFailure(error instanceof Error ? error.message : String(error))
			}
		},
		// The model reads numbered pages; the answer keeps the full output for its line and links.
		toModelOutput: ({ output }) => ({
			type: 'text',
			value: output.results.length
				? output.results.map((result, index) => `[${index + 1}] ${result.title}\n${result.url}${result.published ? ` (${result.published})` : ''}\n${result.content}`).join('\n\n')
				: 'No results.',
		}),
	})
}
