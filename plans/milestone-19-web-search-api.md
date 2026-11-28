# Milestone 19: web search through a search API (Tavily, Exa or Perplexity)

Status: milestone 19 built (2026-11-28): 19.1 to 19.3. Follows `milestone-18-prompt-and-notes.md`. No migration (section 6).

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

Built (19.2):
- Native search removed: OpenRouter's `web_search` server tool; DeepSeek's `deepseek_web_search` / `deepseek_read_url`, the citation part of its middleware (the title stays) and the rule that kept app tools off next to them; `PreparedTurn.appTools`; the catalog's `webSearch` flag; `TurnInput` no longer carries the chat's `webSearch` (`Omit<ChatSettings, 'webSearch'>`). `CHATBOT_TOOL_MODELS` now only marks DeepSeek's PDF models. The "+" menu's note that DeepSeek draws only while thinking with web search on is gone; `scripts/inference-smoke.ts` asks the platforms for no search.
- `searchInference` (`server/utils/search/providers.ts`): the chosen provider with the member's key for it, else the instance key. `webSearchTool` (`server/utils/chat/webSearchTool.ts`): `web_search({ query })`, 5 results, 5 searches an answer, 20 a minute per member; the model reads numbered pages (title, address, date, text); any failure is a `SearchFailure`, whose words the stream passes on (other errors stay "The model could not answer"). Chat route: with the switch on and a model that takes tools, the tool joins the others, on the instance key only while the member's budget lasts; each search writes a `usageEvent` (`kind: 'search'`, `model` the provider, `byok`, its cost) as it happens. The instructions name the tool and ask for Markdown links. `GET /models`: `webSearch` per model is "a key for this member, and the model takes tools". Answers: `tool-web_search` shows "Searching…" / "Searched the web for “…”" / "Web search failed: …", then the pages as source chips (titles on hover). Earlier answers' `source-url` citations still show.
- Tests: `searchInference` (no provider; the member's key, then the instance's; another provider's key does not count); the tool (5 an answer, 20 a minute across answers, a failure's words, the text the model reads). `test/inference.test.ts` lost the native search assertions; `test/context.test.ts` takes the new instructions.
- Found on the way: a search refused by the limit showed "The model could not answer. Try again." on its line, as every stream error did; `SearchFailure` keeps its own words.

Check in Chromium (admin, Tavily with the `.env.dev` key): with no provider no model offered web search; with Tavily both DeepSeek models did, `deepseek-v4-pro` included. On DeepSeek, two `deepseek-flash` lanes asked for the newest Nuxt release each searched five times ("Searched the web for “Nuxt latest stable release version”" and on, five pages each as chips: nuxt.com, endoflife.date, Wikipedia…) and answered "Nuxt 4.7 … 23 November 2026", citing the Nuxt blog; the ledger held 10 `search` rows at $0.008 on the instance key. On OpenRouter (380 of 443 models offered it), asked for six searches, each lane made five and its later calls showed "Web search failed: At most 5 searches can be made in one answer."; the answers said Tailwind was left out for that reason; 10 more `search` rows, platform `openrouter`. With the provider set back to none the "+" menu had no "Web search". The settings were put back (DeepSeek, no provider, no key) and both chats deleted.

Built (19.3):
- `scripts/app-smoke.ts --search`: a "web search (provider)" step per platform for each provider whose key is in `TAVILY_API_KEY`, `EXA_API_KEY` or `PERPLEXITY_API_KEY` (run with `--env-file=.env.dev`), else the provider an admin chose. Each sets the provider (adding the environment's key only where no instance key is set), checks the model is offered web search, and asks: call `web_search` once for "Nuxt framework" and reply with only the address of the first page. It passes when `web_search` ran and the answer names a host from its pages: only the search knows which page came first. The first provider is chosen before the platforms run, so the library question searches beside the file tools. At the end the run puts the admin's provider back and removes the keys it added. `scripts/smoke-client.ts`: a turn's `pages` (the URLs its searches found) in place of `sources`.
- Found on the way: the first version asked for Nuxt's website, which models name from memory: two answers did not search and one named nuxt.com while its search had not found it. The first OpenRouter library question ran with no provider yet chosen.

Live run (`scripts/app-smoke.ts --search` with a second member, 2026-11-28): all steps passed on both platforms. Each provider's search ran once and the answer was its first page, the same on both platforms: Tavily `https://www.contentful.com/blog/nuxt`, Exa `https://learn.nuxt.com/en/concepts`, Perplexity `https://nuxt.com/?from=shenqiku.cn`. The library question called `list_files`, `web_search` and `read_file` on both and gave the codename with the latest Nuxt release (v4.7.0, 23 November). $0.032 recorded on OpenRouter and $0.031 on DeepSeek, searches included. The provider was put back to none and the three keys removed; the second member was deleted. (The first run, before the question was changed, also failed two steps that do not search: the lorebook town spelled "Quorenna" on OpenRouter and "mango" missed in the image and PDF on DeepSeek; both passed in the second.)

## 5. Ceilings

- One provider at a time; members' keys count for the chosen one only.
- Search only, no "read this page": results carry up to 1,500 characters of each page. A `web_fetch` tool is the next step if answers need whole pages.
- Tavily's and Perplexity's prices are constants read from their pricing pages (2026-11-28); Exa's cost comes with each response.
- The key checks of Exa and Perplexity spend one search (about $0.005), not recorded.
- A model without tool calling gets no web search, as before: OpenRouter's server tool also went through tool calling, and DeepSeek's covered `deepseek-flash`, which takes tools.

## 6. Verified before building

1. `userApiKey.platform` and `usageEvent.kind` are plain `text` columns without check constraints (`0000_init.sql`): provider ids and `search` fit without a migration. Checked 2026-11-28.
