import { createError, defineEventHandler, readValidatedBody } from 'nuxt/server'
import { convertToModelMessages, createUIMessageStreamResponse, generateId, generateText, isStepCount, smoothStream, streamText, toUIMessageStream, type TextStreamPart, type ToolSet, type UIMessage } from 'ai'
import { db, schema } from 'hub:db'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { AUTO_FETCH_DEFAULTS, type ChatSettings, type MessageMetadata } from '#shared/utils/chat'
import type { Lorebook } from '#shared/utils/lorebook'
import { chartTool } from '#shared/utils/tools/chart'
import { userPreferencesSchema } from '#shared/utils/preferences'
import { getInstanceSettings } from '#server/utils/core/settings'
import { useServerAuth } from '#server/utils/core/useServerAuth'
import { assertRateLimit } from '#server/utils/core/rateLimit'
import { chatOwner, requireChat } from '#server/utils/chat/access'
import { answerAttempt, applyTurnTrigger, assertWithinBudget, chatAuthors, fallbackTitle, listChatMessages, monthlyBudgetStatus, saveAnswer, turnRequestSchema } from '#server/utils/chat/turns'
import { listChatModels } from '#server/utils/chat/lanes'
import { deleteStoredFiles, resolveAttachments } from '#server/utils/chat/files'
import { imageSetup, makeImage } from '#server/utils/chat/images'
import { imagesForModel, imageTool } from '#server/utils/chat/imageTool'
import { SEARCH_RESULTS, SearchFailure, webSearchTool } from '#server/utils/chat/webSearchTool'
import { pagesForModel, webFetchTool, withoutPageText } from '#server/utils/chat/webFetchTool'
import { contentTools, withoutCharacterText } from '#server/utils/chat/contentTools'
import { repairToolCall } from '#server/utils/chat/repairToolCall'
import { searchInference, searchProviders } from '#server/utils/search/providers'
import { getCatalog, getEndpoints, getPriceOverride, useInference } from '#server/utils/inference'
import { buildContext, type LoreNoteSent } from '#server/utils/chat/context'
import { expandReferences } from '#server/utils/library/references'
import { autoFetch } from '#server/utils/library/autoFetch'
import { fileTools } from '#server/utils/library/fileTools'
import { chatLibraries, listSpace } from '#server/utils/library/libraries'
import { lorebookHistory, lorebookNotes, matchLorebook } from '#server/utils/library/lorebook'
import { searchEntryTexts } from '#server/utils/library/search'
import { fillSearchText } from '#server/utils/library/searchIndex'
import { spaceResolver } from '#shared/utils/librarySpace'
import { findStructureProfile } from '#server/utils/chat/structureProfiles'
import { charactersById, laneLibraries } from '#server/utils/chat/characters'
import { fillPlaceholders, laneIdentity } from '#shared/utils/character'
import { groupInstructions, groupThread, namedSenders } from '#server/utils/chat/group'
import { shownThread, threadTo, withoutImageExchanges } from '#server/utils/chat/thread'
import type { FinishedStep, Pricing } from '#server/utils/inference/types'

const TITLE_INSTRUCTIONS = `Write a title for a chat that starts with the user's message below.
- Under 30 characters, summarizing the message
- Plain text: no quotes, colons, punctuation or Markdown`

const REFUSAL = 'This answer was withheld by the content safety check.'

const textOf = (message: UIMessage) => message.parts.map(part => part.type === 'text' ? part.text : '').join('\n')

/**
 * The lorebook notes one lane's answer is sent (milestone 9 plan, section 2b), with `{{char}}` and `{{user}}` filled:
 * matched in what the lane reads (the user's messages and the answers), sticky and cooldown read from its earlier
 * answers' traces, the chat's auto-fetch settings as the books' defaults.
 */
async function lorebookFor(books: { id: string, lorebook: Lorebook | null }[], input: {
	history: UIMessage[]
	/** The thread up to the message answered, as stored: places in it count messages for the timed options. */
	upTo: { id: string, role: string, chatModelId: string | null }[]
	laneId: string
	names: { char: string, user: string }
	instructions: string | null
	userCharacter: string | null
	autoFetch: ChatSettings['autoFetch']
}): Promise<LoreNoteSent[]> {
	const ids = books.map(book => book.id)
	const notes = (await lorebookNotes(db, ids)).map(note => ({ ...note, text: fillPlaceholders(note.text, input.names) }))
	if (!notes.length) return []
	const settings = { ...AUTO_FETCH_DEFAULTS, ...input.autoFetch }
	const messages = input.history.filter(message => message.role === 'user' || message.role === 'assistant').map(textOf)
	const answers = input.upTo.flatMap((message, at) => message.role === 'assistant' && message.chatModelId === input.laneId ? [{ id: message.id, at }] : [])
	// Entries matched by meaning in SillyTavern are found here by the words of their text, in what the books scan.
	const fuzzyHits = async () => {
		const depth = Math.max(settings.scanMessages, ...books.map(book => book.lorebook?.scanDepth ?? 0))
		await fillSearchText(db, ids)
		const found = await Promise.all(messages.slice(-depth).filter(text => text.trim()).map(text => searchEntryTexts(db, ids, text, 20)))
		return Object.fromEntries(found.flat().map(row => [row.id, true as const]))
	}
	const [sent, hits] = await Promise.all([
		lorebookHistory(db, answers, notes, input.upTo.length),
		notes.some(note => note.lore.fuzzy) ? fuzzyHits() : undefined,
	])
	return matchLorebook({
		books: books.map(book => ({ id: book.id, scanDepth: book.lorebook?.scanDepth, maxChars: book.lorebook?.maxChars, recursive: book.lorebook?.recursive })),
		notes,
		messages,
		instructions: input.instructions,
		userCharacter: input.userCharacter,
		defaults: { scanDepth: settings.scanMessages, maxChars: settings.maxChars },
		length: input.upTo.length,
		sent,
		fuzzyHits: hits,
	}).map(({ note, sticky }) => ({ entryId: note.id, name: note.name, text: note.text, sticky, position: note.lore.position, depth: note.lore.depth, role: note.lore.role }))
}

/**
 * Streams one lane's answer. The client sends only the new message (or the regenerate target) and the lane,
 * never the history. A lane sees its own thread; in a group chat, the shared thread, and its answer joins the round's
 * `speakers`. The client asks a group's speakers one after another, so each reads the answers before it.
 */
export default defineEventHandler(async (event) => {
	// Reads run in a few parallel groups, each one database round trip, before the model is called.
	const [chat, { values: settings }] = await Promise.all([requireChat(event, 'writeChat'), getInstanceSettings(db)])
	const user = await useServerAuth().requireUser(event)
	const request = await readValidatedBody(event, turnRequestSchema)
	// Each answer costs money; a stuck client or script should not be able to run up the bill.
	assertRateLimit(`turn:${user.id}`, 20, 60_000, 'messages')
	const chatId = chat.id
	const group = chat.mode === 'group'

	const startedAt = Date.now()
	const [inference, lanes, budget] = await Promise.all([useInference(db, user.id), listChatModels(db, chatId), monthlyBudgetStatus(db, user)])
	if (!inference) throw createError({ status: 503, statusText: 'No model platform is configured yet. An admin can set one up in the settings.' })
	const { platform, apiKey, byok, config } = inference

	const lane = lanes.find(lane => lane.id === request.chatModelId)
	if (!lane) throw createError({ status: 404, statusText: 'Model not found in this chat' })
	if (!lane.enabled) throw createError({ status: 400, statusText: 'This model is turned off in this chat' })
	// A limit lowered after the lanes were turned on: only the first ones answer.
	const { maxChatModels, maxRegenerations, maxRetries, safetyCheck } = settings
	if (lanes.filter(entry => entry.enabled).findIndex(entry => entry.id === lane.id) >= maxChatModels) {
		throw createError({ status: 400, statusText: `Only the first ${maxChatModels} models in a chat answer. Turn one off first.` })
	}

	// Policy checks: the allowlist, the provider list and the budget.
	const params = lane.params
	const catalog = await getCatalog(db, inference)
	const chosen = lane.platform === platform.id ? catalog.find(model => model.id === lane.modelId) : undefined
	// A model that is no longer offered (or another platform's) falls back to the default, without its model-specific settings.
	const model = chosen ?? catalog.find(model => model.id === config.defaultModel)
	if (!model) throw createError({ status: 400, statusText: 'This chat\'s model is not available. Pick another model.' })

	const providers = chosen && platform.capabilities.providerRouting && params.providers?.length ? params.providers : undefined
	if (providers) {
		const tags = (await getEndpoints(inference, model.id)).map(endpoint => endpoint.tag)
		if (providers.some(tag => !tags.includes(tag))) throw createError({ status: 400, statusText: 'A chosen provider does not serve this model' })
	}
	const levels = model.reasoning ? [...model.reasoningLevels, 'none', 'on'] : []
	const reasoningLevel = chosen && params.reasoningLevel && levels.includes(params.reasoningLevel) ? params.reasoningLevel : undefined

	assertWithinBudget(budget, byok)

	const parentId = await applyTurnTrigger(db, chatId, request, user.id)
	const [previousAttempt, thread] = await Promise.all([
		answerAttempt(db, lane.id, parentId),
		// Every branch: the one read is picked below. A group speaker reads every lane's answers; a separate lane only its own.
		listChatMessages(db, chatId, group ? undefined : lane.id) as Promise<(UIMessage<MessageMetadata> & { parentId: string | null, chatModelId: string | null, userId: string | null })[]>,
	])
	// Each regenerate is one more attempt at the lane's answer to this message; past the admin's cap it is refused.
	const attempt = previousAttempt + 1
	if (attempt > maxRegenerations + 1) {
		throw createError({ status: 429, statusText: `This answer was regenerated ${maxRegenerations === 1 ? 'once' : `${maxRegenerations} times`}, the most allowed.` })
	}
	// The branch up to the message being answered: a regenerated answer does not see what came after, on any branch.
	// `/image` exchanges are not sent.
	const upTo = withoutImageExchanges(threadTo(thread, parentId))
	const firstText = upTo.find(message => message.role === 'user')?.parts.map(part => part.type === 'text' ? part.text : '').join(' ') ?? ''

	// The first enabled lane names the chat, so a chat answered by several lanes is named once.
	// A temporary chat gets no title; "Keep this chat" names it from its first message.
	const firstTurn = !chat.temporary && !chat.title && lanes.find(lane => lane.enabled)?.id === lane.id
	/** Appends one row to the spend ledger and returns the usage. */
	const recordUsage = async (kind: 'chat' | 'title', modelId: string, steps: FinishedStep[], price: Pricing | null = null) => {
		const usage = platform.usage({ model: modelId, steps, price })
		await db.insert(schema.usageEvent).values({
			userId: user.id, chatId, kind, platform: platform.id, model: modelId, byok,
			provider: usage.provider, inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens,
			outputTokens: usage.outputTokens, reasoningTokens: usage.reasoningTokens, costUsd: usage.costUsd,
		})
		return usage
	}

	// On platforms without a native title, a separate call runs alongside the answer.
	const titleModel = firstTurn && !platform.capabilities.nativeTitle ? config.titleModel : undefined
	const titlePromise = titleModel
		? (async () => {
				const prepared = platform.prepare({ apiKey, model: titleModel, userId: user.id, firstTurn: false, safetyCheck })
				const result = await generateText({ model: prepared.model, providerOptions: prepared.providerOptions, instructions: TITLE_INSTRUCTIONS, prompt: firstText })
				await recordUsage('title', titleModel, result.steps)
				return result.text.trim() || undefined
			})().catch((error) => {
				console.error('[chat] title generation failed', error)
				return undefined
			})
		: Promise.resolve(undefined)

	// Web search: the chat's switch, for a model that takes tools, through the search API an admin chose (milestone 19);
	// on the instance key only while the member's budget lasts.
	const takesTools = model.supportedParameters.includes('tools')
	const searchKey = chat.settings.webSearch && takesTools ? await searchInference(db, user.id) : null
	const search = searchKey && (searchKey.byok || budget.budgetUsd === null || budget.spentUsd < budget.budgetUsd) ? searchKey : null
	const webSearch = !!search
	// Content editing (milestone 21): the chat's switch, for a model that takes tools, on the owner's own messages only,
	// so a switch the owner turned on never opens an editor's Characters.
	const contentEditing = !!chat.settings.contentEditing && takesTools && chat.userId === user.id
	const prepared = platform.prepare({
		...params, apiKey, model: model.id, providers, reasoningLevel,
		userId: user.id, firstTurn, safetyCheck,
	})
	// Who the lane is (its Character, else its own name and prompt) and who the user is, with `{{char}}` and `{{user}}` filled.
	// A group speaker is also told who else answers in the chat.
	const answering = lanes.filter(entry => entry.enabled).slice(0, maxChatModels)
	// The chat is the owner's whoever sends: `{{user}}` is the owner, and a Character's libraries are those the owner may read.
	const [characters, owner, authors] = await Promise.all([
		charactersById(db, [...(group ? answering : [lane]).map(entry => entry.characterId), chat.userCharacterId]),
		chatOwner(chat, user),
		chatAuthors(db, thread),
	])
	const userName = owner.name ?? owner.username
	const userCharacter = chat.userCharacterId ? characters[chat.userCharacterId] : undefined
	const identityOf = (entry: typeof lane, modelName: string) => laneIdentity({ lane: entry, character: entry.characterId ? characters[entry.characterId] : undefined, userCharacter, modelName, userName })
	const identity = identityOf(lane, model.name)
	const character = lane.characterId ? characters[lane.characterId] : undefined
	const modelNameOf = (entry: typeof lane) => ((entry.platform === platform.id ? catalog.find(item => item.id === entry.modelId) : undefined) ?? catalog.find(item => item.id === config.defaultModel))?.name ?? 'Model'
	const others = group ? answering.filter(entry => entry.id !== lane.id).map(entry => identityOf(entry, modelNameOf(entry)).names.char) : []
	// A group speaker reads the shared thread, the others' answers under their names (their images too, if it reads
	// images); otherwise the lane's own thread. Each user message is under its sender's name in a group, and in a
	// lane's thread once more than one person writes; the owner's name is `{{user}}`. Images the model drew earlier
	// come as lines of text, the latest also shown again to a model that reads images; pages it read, as one line each.
	const seesImages = model.inputModalities.includes('image')
	const names = { ...Object.fromEntries(Object.entries(authors).map(([id, author]) => [id, author.name])), [chat.userId]: identity.names.user }
	const history = pagesForModel(imagesForModel(group ? groupThread(withoutImageExchanges(shownThread(thread, parentId)), { laneId: lane.id, questionId: parentId, userName: identity.names.user, names, seesImages }) : namedSenders(upTo, names), seesImages))
	// The chat's libraries, then its Character's (those the chat's owner may read): this lane only.
	const libraries = await laneLibraries(db, owner, (await chatLibraries(db, chatId)).map(({ id, name, lorebook }) => ({ id, name, lorebook })), character?.libraryIds ?? [])
	// Lorebooks send their notes by keyword and are never offered to the file tools; the other libraries ("shelves")
	// are auto-fetched and searched by the tools.
	const lorebooks = libraries.filter(library => library.lorebook?.on)
	const shelves = libraries.filter(library => !library.lorebook?.on)
	// The file tools: with libraries, unless turned off, for models that take tools.
	const withFileTools = shelves.length > 0 && chat.settings.fileTools !== false && takesTools
	// The chat's structure profile wraps the thread in its blocks; its `files` paths are looked up in the libraries.
	const profile = await findStructureProfile(db, chat.structureProfileId)
	const profileBlocks = profile?.blocks.map(block => block.kind === 'message' ? { ...block, text: fillPlaceholders(block.text, identity.names) } : block)
	const find = libraries.length && profile?.blocks.some(block => block.kind === 'files') ? spaceResolver(libraries, await listSpace(db, libraries)) : undefined
	const resolvePath = find && ((path: string) => {
		const entry = find(path)
		return entry && { entryId: entry.id, kind: entry.kind }
	})
	const lore = lorebooks.length ? await lorebookFor(lorebooks, { history, upTo, laneId: lane.id, names: identity.names, instructions: identity.systemPrompt, userCharacter: identity.aboutUser ?? null, autoFetch: chat.settings.autoFetch }) : []
	const built = buildContext({
		thread: history, systemPrompt: identity.systemPrompt, promptLabel: identity.promptLabel, examples: identity.examples, closingNote: identity.closingNote, aboutUser: identity.aboutUser,
		group: group ? groupInstructions({ speaker: identity.names.char, others, user: identity.names.user }) : undefined,
		webSearch, contentEditing, memoryLength: chat.settings.memoryLength ?? null, fileTools: withFileTools, profile: profileBlocks, resolvePath,
		lore: lore.length ? { heading: character ? `What ${identity.names.char} knows that bears on this conversation:` : 'Background that bears on this conversation:', notes: lore } : undefined,
	})
	// "@" references (and the profile's files) become the libraries' files and notes, read now, where they stand.
	const referenced = { ...built, ...await expandReferences(db, libraries, built.messages, built.blocks) }
	// Auto-fetch adds the libraries' matching files and notes as one message, not stored: where the profile puts it,
	// else after the conversation. Its `system` scan covers the profile's system blocks too.
	const fetched = shelves.length
		? await autoFetch(db, {
				libraries: shelves,
				settings: chat.settings.autoFetch,
				thread: history,
				systemPrompt: [identity.systemPrompt, ...(profileBlocks ?? []).flatMap(block => block.kind === 'message' && block.role === 'system' ? [block.text] : [])].filter(Boolean).join('\n\n') || null,
				exclude: referenced.blocks.flatMap(block => block.entryId ? [block.entryId] : []),
			})
		: undefined
	const placeholder = referenced.blocks.findIndex(block => block.kind === 'autoFetch' && !block.messageId)
	const context = fetched
		? {
				...referenced,
				messages: referenced.messages.toSpliced(built.autoFetchAt ?? referenced.messages.length, 0, fetched.message),
				blocks: placeholder === -1 ? [...referenced.blocks, ...fetched.blocks] : referenced.blocks.toSpliced(placeholder, 1, ...fetched.blocks),
			}
		: referenced
	// Images: with the chat's switch on, an image model set and an OpenRouter key stored.
	const drawing = chat.settings.images && takesTools ? await imageSetup(db, user.id) : null
	/** The images this answer drew: linked to it once it is saved, deleted if it is not. */
	const drawn: string[] = []
	const tools: ToolSet = {
		...prepared.tools,
		chart: chartTool,
		...(withFileTools && fileTools(db, shelves)),
		...(contentEditing && contentTools(db, { user, protectedIds: chat.settings.selfEditing ? [] : [...lanes.map(entry => entry.characterId), chat.userCharacterId].filter(id => id !== null) })),
		...(search && {
			web_search: webSearchTool({
				userId: user.id,
				// Each search goes in the ledger as it happens, so a stopped answer keeps what it spent.
				search: async (query) => {
					const found = await searchProviders[search.provider].search(search.apiKey, query, SEARCH_RESULTS)
					await db.insert(schema.usageEvent).values({ userId: user.id, chatId, kind: 'search', platform: platform.id, model: search.provider, byok: search.byok, costUsd: found.costUsd })
					return found.results
				},
			}),
			// Reading pages goes with searching (milestone 20).
			web_fetch: webFetchTool({ userId: user.id }),
		}),
		...(drawing && {
			generate_image: imageTool({
				userId: user.id,
				make: async (prompt, aspectRatio) => {
					const image = await makeImage(db, { user, chatId, prompt, aspectRatio, setup: drawing })
					drawn.push(image.fileId)
					return image
				},
			}),
		}),
	}
	const price = await getPriceOverride(db, platform.id, model.id)
	const modelHistory = await resolveAttachments({ db, inference, model, userId: user.id, chatId, libraryIds: libraries.map(library => library.id) }, context.messages).catch((error) => {
		console.error('[chat] attachment failed', error)
		throw createError({ status: 502, statusText: `${platform.id} did not accept an attachment. Try again, or remove it.` })
	})

	const result = streamText({
		...prepared,
		tools,
		instructions: context.instructions,
		messages: await convertToModelMessages(modelHistory, { tools }),
		// Changing a lorebook note takes up to four calls (list, read, read the note, propose) before the answer's text.
		stopWhen: isStepCount(contentEditing ? 8 : 5),
		repairToolCall,
		// Retries rate limits and server errors until the stream starts.
		maxRetries,
		abortSignal: event.req.signal,
		experimental_transform: smoothStream(),
	})

	// Usage is summed over finished steps, so an aborted turn still records what it used.
	const steps: FinishedStep[] = []
	const stream = result.stream.pipeThrough(new TransformStream<TextStreamPart<ToolSet>, TextStreamPart<ToolSet>>({
		transform(part, controller) {
			if (part.type === 'finish-step') steps.push(part)
			controller.enqueue(part)
		},
	}))
	// The lane as it is now, so the answer keeps its label after the lane is renamed or deleted.
	const laneLabel = { name: identity.names.char, color: identity.color }
	const metadata = (finishReason?: string): MessageMetadata => {
		const { title: _, ...usage } = platform.usage({ model: model.id, steps, price })
		return {
			platform: platform.id, model: model.id, lane: laneLabel, attempt, ...usage, durationMs: Date.now() - startedAt,
			...(finishReason === 'content-filter' && { refused: true }),
			...(fetched?.fetched.length && { fetched: fetched.fetched }),
		}
	}

	return createUIMessageStreamResponse({
		stream: toUIMessageStream({
			stream,
			tools,
			sendSources: true,
			generateMessageId: generateId,
			messageMetadata: ({ part }) => part.type === 'start'
				? { platform: platform.id, model: model.id, lane: laneLabel }
				: part.type === 'finish' ? metadata(part.finishReason) : undefined,
			// A failed search is the app's own words (the search line shows them); anything else stays generic.
			onError: (error) => {
				if (error instanceof SearchFailure) return error.message
				console.error('[chat] turn failed', error)
				return 'The model could not answer. Try again.'
			},
			// Runs before the response closes, so a client that refreshes on finish sees the title.
			onEnd: async ({ responseMessage, finishReason, isAborted }) => {
				try {
					const usage = await recordUsage('chat', model.id, steps, price)
					const stored = metadata(finishReason)
					// A page read keeps its address and title, not its text (milestone 20); a Character read, its name (21).
					const parts = stored.refused ? [{ type: 'text' as const, text: REFUSAL }] : withoutCharacterText(withoutPageText(responseMessage.parts))
					// A stopped answer becomes the shown version unless the member chose to keep the earlier one.
					const keepPrevious = isAborted && userPreferencesSchema.parse(user.preferences).stoppedRegenerate === 'keep-previous'
					const saved = parts.length > 0
						&& await saveAnswer(db, { id: responseMessage.id, chatId, parentId, chatModelId: lane.id, parts, metadata: stored }, keepPrevious, group)
					// What the answer was given, for the conversation overview.
					if (saved) await db.insert(schema.turnTrace).values({ messageId: responseMessage.id, blocks: context.blocks })
					if (drawn.length && saved) await db.update(schema.file).set({ messageId: responseMessage.id }).where(inArray(schema.file.id, drawn))
					else if (drawn.length) await deleteStoredFiles(db, drawn, user.id)
					if (firstTurn) {
						const title = (await titlePromise) ?? usage.title ?? fallbackTitle(firstText)
						await db.update(schema.chat).set({ title }).where(and(eq(schema.chat.id, chatId), isNull(schema.chat.title)))
					}
				}
				catch (error) {
					console.error('[chat] saving the turn failed', error)
				}
			},
		}),
	})
})
