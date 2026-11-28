import { experimental_createWebFetchTool as createWebFetchTool } from '@ai-sdk/tool-web-fetch'
import type { UIMessage } from 'ai'
import { assertUrlIsSafeToFetch, createGuardedFetch } from 'guarded-fetch'
// Relative, not `#server`, so this module also loads in `bun test`.
import { assertRateLimit } from '../core/rateLimit'
import { SearchFailure } from './webSearchTool'

/** The most pages a member may read in a minute, across answers. */
export const READS_PER_MINUTE = 30
/** Characters of a page per read; the model asks for the next part with `offset`. */
const READ_CHARS = 20_000

/** A read as `@ai-sdk/tool-web-fetch` returns it (its type is not exported): a page, or why not. */
type WebRead = { type: 'document', url: string, finalUrl: string, title?: string, content?: string } | { type: 'error', url: string, message: string }

// Addresses come from the model, so a request must not reach the server's own network (milestone 20 plan, section 3).
// On Node, guarded-fetch pins every connection to an address it checked, DNS rebinding included. On Bun its dispatcher
// does not run (spike 20.1: a name resolving to 127.0.0.1 was read), so each request, each redirect included, is checked
// before it goes out.
// ponytail: on Bun a DNS server answering differently between the check and the connect (rebinding) still gets
// through; the Node image (`Dockerfile`) has the full guard.
const transport: typeof fetch = process.versions.bun
	? (async (input: RequestInfo | URL, init?: RequestInit) => {
			await assertUrlIsSafeToFetch(input instanceof Request ? input.url : String(input))
			return await fetch(input, init)
		}) as typeof fetch
	: createGuardedFetch()

/**
 * The `web_fetch` tool of one answer: the AI SDK's web fetch (a page as Markdown, 20,000 characters at a time) on the
 * guarded transport, at most 30 reads a minute per member; over that, the call fails and the model is told why.
 */
export function webFetchTool(input: { userId: string }) {
	const reader = createWebFetchTool({ fetch: transport, maxLength: READ_CHARS, maxBytes: 5 * 1024 * 1024, timeout: 15_000 })
	const read = reader.execute!
	return {
		...reader,
		// Async, so a refusal is a failed call, as the AI SDK expects, not a throw before it starts.
		execute: (async (args, options) => {
			try {
				assertRateLimit(`read:${input.userId}`, READS_PER_MINUTE, 60_000, 'page reads')
			}
			catch (error) {
				throw new SearchFailure(error instanceof Error ? error.message : String(error))
			}
			return read(args, options)
		}) as typeof read,
	}
}

const isPage = (output: unknown): output is Extract<WebRead, { type: 'document' }> =>
	typeof output === 'object' && output !== null && (output as WebRead).type === 'document'

/** An answer's parts as saved: each page read keeps its address and title, not its text. */
export function withoutPageText<T extends UIMessage['parts'][number]>(parts: T[]): T[] {
	return parts.map((part) => {
		if (part.type !== 'tool-web_fetch' || !('output' in part) || !isPage(part.output)) return part
		const { content: _, ...kept } = part.output
		return { ...part, output: kept }
	})
}

/**
 * What later turns carry in place of the pages a model read: "[read: title (address)]". The text is not kept, and the
 * model reads a page again if it needs it. A read that failed is left out.
 */
export function pagesForModel<T extends UIMessage>(thread: T[]): T[] {
	return thread.map((message) => {
		if (message.role !== 'assistant' || !message.parts.some(part => part.type === 'tool-web_fetch')) return message
		const parts = message.parts.flatMap((part) => {
			if (part.type !== 'tool-web_fetch') return [part]
			if (!('output' in part) || !isPage(part.output)) return []
			// The address asked for: the one a site serves its Markdown from (nuxt.com's `/raw/…md`) is no page to show.
			return [{ type: 'text' as const, text: `[read: ${part.output.title ? `${part.output.title} (${part.output.url})` : part.output.url}]` }]
		})
		return { ...message, parts }
	})
}
