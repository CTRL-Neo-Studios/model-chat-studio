# Model Chat Studio

A self-hosted AI chat for a small group of people. One instance serves its members, who sign in with GitHub by invitation or open signup, and chat with models from OpenRouter or DeepSeek.

The frontend is based on the [Nuxt UI chat template](https://github.com/nuxt-ui-templates/chat). The backend runs on PostgreSQL and S3-compatible storage.

> Work in progress. The plan and its current phase are in [`plans/milestone-1-chat-foundation.md`](plans/milestone-1-chat-foundation.md).

## Stack

- [Nuxt 4](https://nuxt.com) and [Nuxt UI](https://ui.nuxt.com)
- [NuxtHub](https://hub.nuxt.com) for PostgreSQL (Drizzle ORM) and file storage
- [nuxt-auth-utils](https://github.com/atinux/nuxt-auth-utils) for GitHub OAuth and sessions
- [AI SDK](https://ai-sdk.dev) with the OpenRouter and DeepSeek providers

## Setup

Install dependencies with [Bun](https://bun.sh):

```bash
bun install
```

Copy `.env.example` to `.env.dev` and fill it in. Every variable is described in that file. With `DATABASE_URL` and the storage variables unset, development uses a local PGlite database and local files under `.data/`.

The first person to sign up becomes the admin, so sign up yourself before sharing the address. The inference platform (OpenRouter or DeepSeek) and its API key are then set in the admin dashboard.

## Development

```bash
bun run dev          # http://localhost:3000, reads .env.dev
bun run lint
bun run typecheck
bun run test
```

## Database

```bash
bun run db:generate  # create a migration from server/db/schema.ts
bun run db:migrate:dev   # apply pending migrations to the dev database, reads .env.dev
bun run db:migrate:prod  # apply pending migrations to the production database, reads .env.prod
```

## Production

Copy `.env.example` to `.env.prod`, then:

```bash
bun run build        # needs no environment
bun run preview      # serves the build locally, reads .env.prod
```

Or as a container. The build needs no environment and the image holds no secrets, so it can be published; the running container gets the variables:

```bash
# Bun installs and builds, Node runs the server
docker build -t model-chat-studio .
# Bun does everything (Nitro's `bun` preset)
docker build -f Dockerfile.bun -t model-chat-studio:bun .

docker run -p 3000:3000 --env-file .env.prod model-chat-studio
```

The image holds only `.output/`, so run migrations from a checkout (below).

With web search on, models can read web pages (`web_fetch`). On Node (`Dockerfile`), every connection is pinned to an address checked as public, so a page address cannot reach the server's own network, DNS rebinding included. On Bun (`Dockerfile.bun`) each address is checked before the request instead, which a DNS server answering differently between the check and the connection can get past: prefer the Node image where the container can reach anything private.

On [Dokploy](https://dokploy.com), create an Application from this repository:

- **Build Type:** Dockerfile. **Dockerfile Path:** `Dockerfile` (or `Dockerfile.bun`). **Docker Context Path:** `.`
- **Environment:** the variables from `.env.example`. Dokploy passes them to the running container; the build does not use them.
- **Domains:** container port `3000`, with HTTPS.

Before deploying a new version, apply its migrations from a checkout: `bun run db:migrate:prod` (or `DATABASE_URL=… bunx nuxt db migrate`). They do not run on their own.

The session cookie is `Secure`, so anything other than `localhost` needs HTTPS.

## Smoke runs

Against the platforms directly, with API keys:

```bash
OPENROUTER_API_KEY=… DEEPSEEK_API_KEY=… bun scripts/inference-smoke.ts        # turns, routing, platform switch
OPENROUTER_API_KEY=… DEEPSEEK_API_KEY=… bun scripts/attachments-smoke.ts     # image, PDF, speech to text
```

Through a running instance, as an admin (it switches the active platform for the run and back):

```bash
SESSION=<nuxt-auth-session cookie> BASE_URL=http://localhost:3000 bun scripts/app-smoke.ts [--search]
SESSION=<nuxt-auth-session cookie> BASE_URL=http://localhost:3000 bun scripts/decision-battery.ts [--model typesafe/jev-1.14] [--repeats 3]
```

`app-smoke.ts` runs, on each platform with an instance key: a turn, an image and a PDF, a regenerate, two models answering one message, a library note found and read with the file tools, a Character with a lorebook note proposed by the model and created, then its greeting changed and applied (content editing), a group round in the order the message asks for (the second speaker given the first one's answer), dictation, the spend ledger, and deleting the chat. `--search` adds web search to the library question, a web search turn per search provider (each whose key is in `TAVILY_API_KEY`, `EXA_API_KEY` or `PERPLEXITY_API_KEY`, else the one an admin chose; run with `--env-file=.env.dev` for the keys) and a page read with `web_fetch`; searches cost $0.005 to $0.008 each, reading nothing, and the run puts the search settings back. The test files are made with macOS tools; elsewhere pass `--wav`, `--image` and `--pdf`.

`decision-battery.ts` asks the decision model who answers spike G's messages, through `POST /chats/:id/speakers`, with two and three participants in both orders; it sets the decision model for the run and puts the setting back, prints every miss, and fails below 95%. It needs an OpenRouter key; a run of 66 calls costs about $0.002 and takes about 5 minutes (the route allows 20 calls a minute).

## Content editing

A chat's "Content editing" switch (the prompt's "+" menu, off by default) lets the model read the member's Characters and propose new ones or changes to their own, lorebook notes included. Nothing changes until the chat's owner presses Create or Apply under the proposal. The Characters in the chat can only be read unless "Let Characters change themselves" is on too. An editor's messages in a shared chat never get these tools.

## Limits

- Each member can request 20 answers and 20 transcriptions a minute; one address can make 600 requests a minute in total. The counters live in the server process.
- Attachments are at most 8 MB, recordings at most 2 minutes.
