# Milestone 20: reading web pages (`web_fetch`)

Status: planned (2026-11-28), not built. Follows `milestone-19-web-search-api.md`. No migration.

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

## 5. Ceilings

- No JavaScript: pages that render in the browser come back nearly empty (the tool says so to the model). No PDFs or images.
- Reading follows the search switch: without a search provider, no reading either.
- A page read once is not re-read on later turns; the model reads it again if it needs it.
- Prompt injection from pages is mitigated by instructions only (section 1).

## 6. Smoke script fix (done 2026-11-28, before this milestone)

`scripts/app-smoke.ts` treats a `SECOND_SESSION` that signs in as the same member as `SESSION` as none, says so, and skips the steps that need a second member. With the admin's own account as the "second member", its listing went up at once in reviewed mode (nobody reviews their own), which failed "review, stars and reports".
