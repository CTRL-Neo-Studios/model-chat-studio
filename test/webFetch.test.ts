import { afterEach, expect, test } from 'bun:test'
import type { UIMessage } from 'ai'
import { pagesForModel, READS_PER_MINUTE, webFetchTool, withoutPageText } from '../server/utils/chat/webFetchTool'

const realFetch = globalThis.fetch
afterEach(() => {
	globalThis.fetch = realFetch
})

const read = (tool: ReturnType<typeof webFetchTool>, url: string) => tool.execute!({ url }, { toolCallId: url, messages: [] }) as Promise<{ type: string, title?: string, content?: string, errorCode?: string }>

test('reads a page as Markdown, refuses private addresses without fetching, and a member\'s thirty-first read in a minute', async () => {
	let fetched = 0
	globalThis.fetch = (async () => (fetched++, new Response('<html><head><title>Example Domain</title></head><body><main><h1>Example Domain</h1><p>This domain is for use in documentation examples.</p></main></body></html>', { headers: { 'content-type': 'text/html' } }))) as unknown as typeof fetch
	const tool = webFetchTool({ userId: crypto.randomUUID() })
	// A public address written as an IP: no DNS needed for the check.
	const page = await read(tool, 'http://93.184.215.14/')
	expect([page.type, page.title]).toEqual(['document', 'Example Domain'])
	expect(page.content).toContain('documentation examples')
	expect((await read(tool, 'http://127.0.0.1:3000/')).errorCode).toBe('url_not_allowed')
	expect(fetched).toBe(1)

	for (let index = 2; index < READS_PER_MINUTE; index++) await read(tool, `http://93.184.215.14/${index}`)
	await expect(read(tool, 'http://93.184.215.14/last')).rejects.toThrow('Too many page reads')
})

const answer = (parts: UIMessage['parts']): UIMessage => ({ id: 'a', role: 'assistant', parts })
const pagePart = { type: 'tool-web_fetch', toolCallId: 'r1', state: 'output-available', input: { url: 'https://example.com' }, output: { type: 'document', url: 'https://example.com', finalUrl: 'https://example.com/', title: 'Example Domain', contentType: 'text/html', content: 'Long page text', offset: 0, totalLength: 14 } } as UIMessage['parts'][number]
const failedPart = { type: 'tool-web_fetch', toolCallId: 'r2', state: 'output-available', input: { url: 'https://gone.example' }, output: { type: 'error', url: 'https://gone.example', errorCode: 'http_error', message: 'Not found', statusCode: 404 } } as UIMessage['parts'][number]

test('a saved answer keeps each read\'s address and title, not its text', () => {
	const [kept, failed, text] = withoutPageText([pagePart, failedPart, { type: 'text', text: 'It says hello.' }]) as Record<string, unknown>[]
	expect(kept!.output).toEqual({ type: 'document', url: 'https://example.com', finalUrl: 'https://example.com/', title: 'Example Domain', contentType: 'text/html', offset: 0, totalLength: 14 })
	expect(failed).toEqual(failedPart as unknown as Record<string, unknown>)
	expect(text).toEqual({ type: 'text', text: 'It says hello.' })
})

test('later turns carry a read as one line; a failed read and other messages are left as they are', () => {
	const question: UIMessage = { id: 'q', role: 'user', parts: [{ type: 'text', text: 'What does it say?' }] }
	const [asked, answered] = pagesForModel([question, answer([pagePart, failedPart, { type: 'text', text: 'It says hello.' }])])
	expect(asked).toBe(question)
	expect(answered!.parts).toEqual([{ type: 'text', text: '[read: Example Domain (https://example.com)]' }, { type: 'text', text: 'It says hello.' }])
})
