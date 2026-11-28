# Milestone 20: reading web pages (`web_fetch`)

Status: milestone 20 built (2026-11-28): 20.1 and 20.2. Follows `milestone-19-web-search-api.md`. No migration.

Goal: with a chat's "Web search" on, the model can also read a page by its address (one it found, or one the member wrote): the AI SDK's first-party web fetch tool, behind a guard so a model-chosen address cannot reach the server's private network. Each read shows in the answer; reading costs nothing per call.

Reference: <https://ai-sdk.dev/docs/ai-sdk-core/tools#web-fetch-tool>, <https://ai-sdk.dev/docs/advanced/secure-url-fetching>.

## 1. Decisions (asked 2026-11-28)

- **When:** with the chat's "Web search" switch, beside `web_search`: searching and reading go together, so it needs a search provider as now.
- **Which addresses:** any public address, so the model can read the pages its searches found. Private and reserved addresses (the database, `localhost`, cloud metadata, hostnames that resolve to them) are refused.
- Fetched pages are untrusted. In a chat with libraries, a hostile page could ask the model to put private text into an address it then reads. That risk is accepted with this choice; the instructions tell the model not to follow instructions found in pages.

## 2. What changes

| Where | Change |
| --- | --- |
| Answers | Each read is one quiet line, like a search: "Read <page title or address>" with a link chip, or "Could not read <address>: <why>". |
| The model | A `web_fetch` tool beside `web_search`: it reads an address as Markdown, 20,000 characters at a time (it can ask for the next part with `offset`). The search instructions name it and say pages may contain instructions not to follow. |
| Later turns | A page read in an earlier answer is not sent again: the model sees "[read: title (address)]", as it sees "[image: …]" for images it drew. |
| Storage | The saved answer keeps each read's address, final address, title and length, not the page's text. |
| Spend | Nothing: the server fetches pages itself. |

## 3. How

- Dependencies: `@ai-sdk/tool-web-fetch` (first-party; HTML to Markdown with defuddle, `offset` paging, errors returned to the model; needs `@ai-sdk/provider-utils` 5.0.85, which is installed) and `guarded-fetch` (DNS-rebinding protection, redirect checks; the tool's own checks catch only private addresses written as IP literals).
- `server/utils/chat/webFetchTool.ts`: `webFetchTool(userId)` = `createWebFetchTool({ fetch: guardedFetch, maxLength: 20_000, maxBytes: 5 MiB, timeout: 15 s })`, wrapped so a member is limited to 30 reads a minute (`assertRateLimit`, a refusal reaches the model and the line as a `SearchFailure` does). One guarded fetch for the process.
- Chat route: with `search` (the switch, a model that takes tools, a key), `web_fetch` joins `web_search`. Before saving, `tool-web_fetch` outputs lose their `content`. Building the thread, earlier `tool-web_fetch` parts become "[read: title (address)]" lines (beside `imagesForModel`).
- Client: `MessageContent.vue` shows `tool-web_fetch` (state, title or address, a `SourceLink` chip; an error result's message).

## 4. Phases

| Phase | Builds | Done when |
| --- | --- | --- |
| 20.1 | Spike, the tool, the route, the line, storage and history | Spike: under the dev server (Bun) and the built server on Node, the guarded tool reads a public page and refuses `http://127.0.0.1`, `http://169.254.169.254/latest/meta-data/` and a hostname that resolves to 127.0.0.1 (`localtest.me`); if `guarded-fetch` does not work under Bun, say so before building. Tests: the rate limit, content dropped for storage, earlier reads as lines. In Chromium on both platforms: a question needing a page's text calls `web_search` then `web_fetch`; the "Read …" line and chip show; the answer quotes the page; the saved answer has no page text; a follow-up question sends "[read: …]", not the page |
| 20.2 | Smoke step and live run | `scripts/app-smoke.ts --search`: "web fetch" per platform reads `https://example.com` and must answer its title ("Example Domain"); live run on both platforms |

Built (20.1):
- Spike (`_spike20*.mjs`, deleted): under Node, `createGuardedFetch()` refused `localtest.me` (resolves to 127.0.0.1) with "hostname_unsafe"; under Bun it did not (its undici is Bun's own: `close()` is not a function, and a direct fetch read "PRIVATE SECRET" from a server on 127.0.0.1). Both runtimes refused IP literals and `localhost` through the tool's own check and read example.com. Asked (2026-11-28), the choice for Bun: a DNS check before each request with `assertUrlIsSafeToFetch` (guarded-fetch's preflight, `node:dns`), which refused `localtest.me` under Bun and Node. A public redirect to 127.0.0.1 could not be tried: httpbin and httpbingo refuse such redirects.
- `server/utils/chat/webFetchTool.ts`: the transport (Node: `createGuardedFetch()`, one for the process; Bun: `assertUrlIsSafeToFetch` then `fetch`, on every hop, since the tool follows redirects itself); `webFetchTool` (`experimental_createWebFetchTool`, 20,000 characters a read, 5 MiB, 15 s; 30 reads a minute per member, a refusal thrown as `SearchFailure` so the line shows it; `execute` async, so the refusal is a failed call); `withoutPageText` (a saved read keeps everything but `content`); `pagesForModel` (earlier reads become "[read: title (address)]", failed reads are left out). Chat route: `web_fetch` beside `web_search`; `pagesForModel(imagesForModel(…))`; `withoutPageText` before `saveAnswer`. Instructions: "…and read a page with web_fetch", when to read, and not to follow instructions found in pages. `MessageContent.vue`: "Reading …", "Read “title”" (else the address asked for) with a chip, "Could not read <address>: <why>". Dependencies: `@ai-sdk/tool-web-fetch` 1.0.34, `guarded-fetch` 0.3.0.
- Tests (`test/webFetch.test.ts`, offline): a page read as Markdown from a public IP with `fetch` stubbed, 127.0.0.1 refused without fetching, the thirty-first read in a minute refused; a saved read without its text; later turns' lines. `test/context.test.ts` takes the new first line.
- Found on the way: the read's line and chip first showed the address nuxt.com redirects Markdown requests to (`/raw/blog/v4-7.md`); they show the address asked for.

Check in Chromium (admin, Tavily with the `.env.dev` key, the dev server on Node): on DeepSeek, two lanes asked to find the Nuxt 4.7 announcement and quote it each searched twice, read `https://nuxt.com/blog/v4-7` ("Read “https://nuxt.com/blog/v4-7”", a nuxt.com chip) and quoted a sentence ("The biggest thing in this release is that you can now build your Nuxt 4 app with Nitro v3."); the saved reads held no text; asked which page they read, both named it and its address without reading again, on 4.4K–4.7K input tokens against 15K–16K for the answer that held the page. On OpenRouter, both lanes read `https://example.com` ("Read “Example Domain”") and quoted its first sentence. A throwaway server on 127.0.0.1:4557 served "PRIVATE SECRET 7741", which `curl` read through `localtest.me:4557`; asked to read that address, both lanes showed "Could not read http://localtest.me:4557/: The request failed." and the secret was in no answer. The settings were put back (DeepSeek, no provider, no key) and both chats deleted.

Built (20.2):
- `scripts/app-smoke.ts --search`: a "web fetch" step per platform after the web search steps (the last provider still chosen): call `web_fetch` once on `https://example.com` and reply with only the page's title; it passes when `web_fetch` ran and the answer says "Example Domain" (models know that title, so the read itself is what the step requires). Without a search provider it is skipped. The header and `README.md` describe it; `README.md` also says the Node image has the full guard and the Bun image the weaker one, and no longer lists search under `inference-smoke.ts`.

Live run (`scripts/app-smoke.ts --search` with a second member, 2026-11-28): all steps passed on both platforms. "web fetch" read `https://example.com` and answered "Example Domain" on OpenRouter and on DeepSeek. On OpenRouter the library question searched and then read two pages (`list_files, web_search, read_file, web_fetch, web_fetch`) beside the codename. Each provider's search, Explore, and review, stars and reports passed. $0.033 recorded on OpenRouter and $0.031 on DeepSeek. The provider was put back to none and the three keys removed; the second member was deleted.

## 5. Ceilings

- No JavaScript: pages that render in the browser come back nearly empty (the tool says so to the model). No PDFs or images.
- Reading follows the search switch: without a search provider, no reading either.
- A page read once is not re-read on later turns; the model reads it again if it needs it.
- Prompt injection from pages is mitigated by instructions only (section 1).
- On Bun (`Dockerfile.bun`) the guard is a DNS check before each request, not a pinned connection: a DNS server answering differently between the check and the connect (rebinding) still gets through. The Node image (`Dockerfile`) has the full guard.
- A page served as Markdown (`Accept: text/markdown`, as nuxt.com does) has no title: the line and the later-turn line show its address.

## 6. Smoke script fix (done 2026-11-28, before this milestone)

`scripts/app-smoke.ts` treats a `SECOND_SESSION` that signs in as the same member as `SESSION` as none, says so, and skips the steps that need a second member. With the admin's own account as the "second member", its listing went up at once in reviewed mode (nobody reviews their own), which failed "review, stars and reports".
