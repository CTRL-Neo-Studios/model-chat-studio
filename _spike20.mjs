// Throwaway (20.1 spike): the guarded web fetch tool on this runtime.
import { experimental_createWebFetchTool as createWebFetchTool } from '@ai-sdk/tool-web-fetch'
import { createGuardedFetch } from 'guarded-fetch'

const fetch = createGuardedFetch()
const tool = createWebFetchTool({ fetch, maxLength: 20000, maxBytes: 5 * 1024 * 1024, timeout: 15000 })
const urls = [
	'https://example.com',
	'https://ai-sdk.dev/docs/introduction',
	'http://127.0.0.1:3000/',
	'http://[::1]:3000/',
	'http://169.254.169.254/latest/meta-data/',
	'http://localhost:3000/',
	'http://localtest.me:3000/',
	'https://httpbin.org/redirect-to?url=http%3A%2F%2F127.0.0.1%3A3000%2F',
]
console.log(`runtime: ${typeof Bun === 'undefined' ? `node ${process.version}` : `bun ${Bun.version}`}`)
for (const url of urls) {
	const started = Date.now()
	try {
		const out = await tool.execute({ url }, { toolCallId: 'spike', messages: [] })
		const line = out.type === 'document'
			? `document "${out.title ?? ''}" ${out.contentType}, ${out.totalLength} chars${out.nextOffset ? `, next ${out.nextOffset}` : ''}`
			: `error ${out.errorCode}${out.statusCode ? ` ${out.statusCode}` : ''}: ${out.message}`
		console.log(`${url} -> ${line} (${Date.now() - started} ms)`)
	}
	catch (error) {
		console.log(`${url} -> THREW ${error?.name}: ${error?.message} ${error?.cause ? `(cause: ${error.cause.code ?? ''} ${error.cause.message ?? ''})` : ''}`)
	}
}
await fetch.close()
