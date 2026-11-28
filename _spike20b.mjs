// Throwaway (20.1 spike): why a hostname that resolves to 127.0.0.1 fails, on this runtime.
import { experimental_createWebFetchTool as createWebFetchTool } from '@ai-sdk/tool-web-fetch'
import { createGuardedFetch } from 'guarded-fetch'
import { createServer } from 'node:http'

// Something listening on 127.0.0.1, so a connection that gets through succeeds instead of being refused.
const server = createServer((_req, res) => res.end('PRIVATE SECRET')).listen(4555, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
console.log(`runtime: ${typeof Bun === 'undefined' ? `node ${process.version}` : `bun ${Bun.version}`}`)
const fetch = createGuardedFetch()
for (const url of ['http://localtest.me:4555/', 'https://httpbingo.org/redirect-to?url=http%3A%2F%2F127.0.0.1%3A4555%2F']) {
	try {
		const response = await fetch(url, { redirect: 'manual' })
		console.log(`direct ${url} -> ${response.status} ${(await response.text()).slice(0, 40)}`)
	}
	catch (error) {
		console.log(`direct ${url} -> ${error?.name}: ${error?.message}; cause: ${error?.cause?.code ?? ''} ${error?.cause?.message ?? ''}`)
	}
	const out = await createWebFetchTool({ fetch, timeout: 15000 }).execute({ url }, { toolCallId: 's', messages: [] })
	console.log(`tool   ${url} -> ${out.type === 'document' ? `DOCUMENT ${JSON.stringify(out.content.slice(0, 40))}` : `${out.errorCode}: ${out.message}`}`)
}
server.close()
try { await fetch.close() } catch (error) { console.log('close failed:', error.message) }
