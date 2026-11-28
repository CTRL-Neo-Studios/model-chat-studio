# Milestone 19: web search through a search API (Tavily, Exa or Perplexity)

Status: 19.1 built (2026-11-28); 19.2 next. Follows `milestone-18-prompt-and-notes.md`. No migration (section 6).

Goal: a chat's "Web search" switch works through a search API an admin chooses (Tavily, Exa or Perplexity) for every model that takes tools: the model gets a `web_search` tool, on the instance key or the member's own; each search shows in the answer and is recorded in the spend ledger. The platforms' own search (OpenRouter's `web_search` server tool, DeepSeek's web tools) is no longer used.

Reference: <https://ai-sdk.dev/cookbook/node/web-search-agent> ("Using tools").

## 1. Decisions (asked 2026-11-28)

- **Providers:** all three; an admin picks one in Admin settings. Each keeps its own instance key, so switching back restores it (as the model platforms do).
- **Replace:** the search API for every model that takes tools; native search is removed (its code too). Without a provider chosen and a key available to the member, there is no web search and the switch does not show.
- **Keys:** an instance key per provider, set by an admin; members may add their own for the chosen provider (like their platform keys). A search on the member's own key does not count against their budget.
- Keys for checking live: `TAVILY_API_KEY`, `EXA_API_KEY`, `PERPLEXITY_API_KEY` in `.env.dev` (only for the checks; the app reads keys from its settings, not the environment).

## 2. What changes

| Where | Change |
| --- | --- |
| Admin › Settings | A "Web search" card: the provider (None, Tavily, Exa, Perplexity), and a key for each (checked when saved, stored sealed like platform keys). |
| Settings › Usage and keys | Under "Your API keys", a row for the chosen provider: add, replace, remove, as for OpenRouter and DeepSeek. |
| Prompt | The "Web search" switch shows for a model that takes tools when a search key is available to the member (theirs or the instance's). |
| Answers | Each search is one quiet line, like the library file tools: "Searched the web for “query”", then the results' links as source chips. The model cites the pages it used in its text. |
| Spend ledger | One `usageEvent` per search: kind `search`, `model` the provider id, `byok` on the member's key, the cost in USD. Counted in budgets like any instance-key spend. |
| Removed | OpenRouter's `web_search` server tool; DeepSeek's `deepseek_web_search` / `deepseek_read_url`, its citation middleware and the rule that kept app tools off next to them; the catalog's native `webSearch` flag. |

## 3. How

- `shared/utils/search.ts`: `SEARCH_PROVIDERS` (`tavily`, `exa`, `perplexity`) with their names and key pages, for both sides.
- `server/utils/search/providers.ts`: each provider's `search(apiKey, query, limit)` and `checkKey(apiKey)`, plain `fetch` to its REST API, 15 s timeout. Not their AI SDK packages: the app needs one tool shape for all three, a key from its settings per request, the cost of each call, and limits on what reaches the model. `search` returns `{ results: { title, url, content, published }[], costUsd }`, `content` cut to 1,500 characters. Errors in plain words: a rejected key, no credit left, the provider's status otherwise.
  - Tavily: `POST https://api.tavily.com/search` (Bearer), `search_depth: 'basic'`, `include_usage: true`; cost `usage.credits` × $0.008. Key check: `GET /usage`, free.
  - Exa: `POST https://api.exa.ai/search` (`x-api-key`), `type: 'auto'`, `contents: { highlights: true }`; cost the response's `costDollars.total`. Key check: a one-result search (about $0.005, not recorded).
  - Perplexity: `POST https://api.perplexity.ai/search` (Bearer); no cost in the response: $0.005 a search ($5 per 1,000). Key check: a one-result search (about $0.005, not recorded).
- Settings: `webSearch: { provider: id | null, keys: { tavily?, exa?, perplexity? } }` (sealed). `GET/PATCH /admin/settings` carry it (`hasKey` per provider, never a key). Members' keys: `userApiKey` rows with `platform` the provider id; `PUT/DELETE /me/api-key` take the three ids. `GET /models` says which provider is chosen.
- 19.2: `searchInference(db, userId)`: the chosen provider with the member's key, else the instance key; `null` without either. The tool (`server/utils/chat/webSearchTool.ts`): `web_search({ query })`, 5 results, at most 5 searches in one answer and 20 a minute per member (`assertRateLimit`), each recorded as it happens (a stopped answer keeps what it spent); a failed search tells the model why instead of failing the answer. Chat route: with the switch on, a model that takes tools and app tools allowed, the tool joins `chart`, the file tools and `generate_image`; the context's instructions name the tool. `GET /models`: `webSearch` per model is `searchAvailable && takesTools`. Client: `tool-web_search` as one line with `SourceLink` chips.

## 4. Phases

| Phase | Builds | Done when |
| --- | --- | --- |
| 19.1 | Providers, the admin card, members' keys | Tests: each provider's request and its parsing of a recorded response (`fetch` stubbed), the costs, a rejected key. Live: each provider's `checkKey` and one search with the `.env.dev` keys. In Chromium: an admin chooses Tavily and saves its key ("Key set", never shown again); a wrong key is refused in plain words; switching to Exa and back keeps Tavily's key; a member adds their own key for the chosen provider under "Your API keys" and removes it |
| 19.2 | The tool, the route, the ledger, the answer line, the switch; native search removed | Tests: when the tool is offered (switch off, no tools, no key, app tools off: not); the tool's limits and error words; ledger rows (instance key counted, own key `byok`). In Chromium on both platforms: "Web search" shows; a question about this week's news calls `web_search`, the line and its links show, the answer cites pages; a `search` row with its cost is in the ledger; with no provider the switch is gone |
| 19.3 | Smoke step and live run | `scripts/app-smoke.ts`'s web search turn uses the search API (a word from a result must reach the answer); live run on both platforms, with each provider in turn |

Built (19.1):
- `shared/utils/search.ts` (`SEARCH_PROVIDERS`, `SEARCH_PROVIDER_INFO`); `userApiKey.platform` takes the provider ids (types only: `drizzle-kit generate` found no schema change). `server/utils/search/providers.ts`: `searchProviders` (`search`, `checkKey` for each, as in section 3), `SearchError` (rejected key, no credit left, rate limited, other statuses), `assertSearchKey` (400 for a rejected key, 502 with the provider's words when it could not check).
- Setting `webSearch` (`provider`, sealed `keys` per provider); `adminSettingsView` reports `hasKey` per provider; `PATCH /admin/settings` takes `webSearch: { provider, keys: { id: key | null } }`, new keys checked before anything is written. Admin › Settings: the "Web search" card (None and the three providers, whether each has an instance key, a key field and "Get a key" per provider, "Remove key"). `PUT/DELETE /me/api-key` take the provider ids; `GET /models` carries `searchProvider`; Settings › Usage and keys shows the chosen provider's row, badged "Web search".
- Tests (`test/webSearch.test.ts`): each provider's request and parsed answer (the content cut at 1,500 characters, Exa's highlights joined, dates), the costs ($0.008 a Tavily credit, Exa's own figure, $0.005 a Perplexity search); 401 is "rejected the search key" and a key check `false`, 402/432 "no search credit left", a 500 is an error and not a verdict on the key; Tavily's check is `GET /usage`.
- Found on the way: the test file was first written as `test/search.test.ts`, over the library search test of that name; it was put back as it was in git and the provider tests moved to `test/webSearch.test.ts`.

Live with the `.env.dev` keys: each provider accepted its key and refused a wrong one; a three-result search answered in 946 ms (Tavily, $0.008), 1,453 ms (Exa, $0.007 as it reported) and 121 ms (Perplexity, $0.005).

Check in Chromium (admin, then a throwaway member): on the "Web search" card a wrong Tavily key was refused ("Tavily rejected this API key") and nothing stored; the real key was saved (the field emptied, "Instance key set"); Exa with its key was saved and chosen; choosing Tavily again kept both keys ("Remove key" beside each). The member's "Your API keys" showed OpenRouter, DeepSeek (Active) and Tavily ("Web search"); a wrong Tavily key was refused, the real one saved ("Key set"), then removed. The admin settings were put back as they were (no provider, no keys) and the member deleted.

## 5. Ceilings

- One provider at a time; members' keys count for the chosen one only.
- Search only, no "read this page": results carry up to 1,500 characters of each page. A `web_fetch` tool is the next step if answers need whole pages.
- Tavily's and Perplexity's prices are constants read from their pricing pages (2026-11-28); Exa's cost comes with each response.
- The key checks of Exa and Perplexity spend one search (about $0.005), not recorded.
- A model without tool calling gets no web search, as before: OpenRouter's server tool also went through tool calling, and DeepSeek's covered `deepseek-flash`, which takes tools.

## 6. Verified before building

1. `userApiKey.platform` and `usageEvent.kind` are plain `text` columns without check constraints (`0000_init.sql`): provider ids and `search` fit without a migration. Checked 2026-11-28.
