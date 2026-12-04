import { effectScope, type EffectScope } from 'vue'
import type { ChatMessage } from './useLaneAnswers'

type Authors = Record<string, { name: string, avatarUrl: string | null }>

/** A chat's thread as it is shown, and its answers being written. */
interface ChatSession {
	messages: Ref<ChatMessage[]>
	/** Every version's id of the answers that have several, keyed by the version shown (owner only). */
	versions: Ref<Record<string, string[]>>
	/** Every branch's first message at the places that have several, keyed by the one shown (owner only). */
	branches: Ref<Record<string, string[]>>
	/** Who sent the user messages, by id (milestone 11). */
	authors: Ref<Authors>
	answers: ReturnType<typeof useLaneAnswers>
	/** A message refused because someone else wrote first, for the next page that shows the chat to hand back. */
	movedOn: Ref<ChatMessage | null>
}

interface Kept extends ChatSession {
	scope: EffectScope
	/** Pages showing the chat now. */
	pages: number
}

// Sessions kept in this tab: one per chat that a page shows or that has an answer being written (milestone 22).
const sessions = shallowRef<Record<string, Kept>>({})

/** The chats with an answer being written in this tab, wherever the member is: the sidebar shows them. */
export const liveChatIds = computed(() => Object.entries(sessions.value).flatMap(([id, session]) => session.answers.busy.value ? [id] : []))

/** Drops a chat's session once no page shows it and nothing is being written. The cached chat already has it all. */
function release(chatId: string) {
	const session = sessions.value[chatId]
	if (!session || session.pages > 0 || session.answers.busy.value) return
	session.scope.stop()
	const { [chatId]: _, ...rest } = sessions.value
	sessions.value = rest
}

/** Stops a chat's answers being written and drops its session: the chat is being deleted or discarded. */
export function stopChatSession(chatId: string) {
	sessions.value[chatId]?.answers.stop()
	release(chatId)
}

/** The session's state and answers, from the cached chat; the cached chat follows them. */
function makeSession(chatId: string): ChatSession {
	const queryCache = useQueryCache()
	const key = chatQuery(chatId).key
	const cached = queryCache.getQueryData(key)
	const messages = shallowRef<ChatMessage[]>((cached?.messages ?? []) as ChatMessage[])
	const versions = shallowRef<Record<string, string[]>>({ ...cached?.versions })
	const branches = shallowRef<Record<string, string[]>>({ ...cached?.branches })
	const authors = shallowRef<Authors>({ ...cached?.authors })
	const movedOn = shallowRef<ChatMessage | null>(null)

	// The server names the chat at the end of the first answer.
	async function refreshTitle() {
		if (queryCache.getQueryData(key)?.title) return
		// Fetched, not invalidated: while no page shows the list (the answer ended on another page), invalidating it
		// does not read it again.
		await queryCache.fetch(queryCache.ensure(chatsQuery))
		const named = queryCache.getQueryData(chatsQuery.key)?.find(chat => chat.id === chatId)?.title
		const chat = queryCache.getQueryData(key)
		if (named && chat) queryCache.setQueryData(key, { ...chat, title: named })
	}

	// What the answers need from the chat and the member is read from the cache: a page may not be open to ask.
	const answers = useLaneAnswers(chatId, messages, {
		onAnswered: refreshTitle,
		keepPreviousOnStop: () => (queryCache.getQueryData(meQuery.key)?.preferences.stoppedRegenerate ?? 'keep-previous') === 'keep-previous',
		inTurn: () => queryCache.getQueryData(key)?.mode === 'group',
		onVersion: (previousId, id) => {
			const { [previousId]: list, ...rest } = versions.value
			versions.value = { ...rest, [id]: [...(list ?? [previousId]), id] }
		},
		onMovedOn: question => movedOn.value = question,
	})

	// The cached chat follows the thread, so a page that opens later shows it as it is now, without a refetch.
	watch([messages, versions, branches, authors], () => {
		const chat = queryCache.getQueryData(key)
		if (chat) queryCache.setQueryData(key, { ...chat, messages: messages.value as typeof chat.messages, versions: versions.value, branches: branches.value, authors: authors.value })
	})
	return { messages, versions, branches, authors, answers, movedOn }
}

/**
 * The chat's thread and its answers being written, for the page that shows it (milestone 22). The session outlives
 * the page while an answer is being written: the request goes on, and a page that opens the chat again takes the
 * same session, so the answer shows live with Stop, or finished. It is dropped once no page shows it and nothing is
 * being written. Call it in a component's setup.
 */
export function useChatSession(chatId: string): ChatSession {
	// On the server a session is the page's only: module state there would be shared between requests.
	if (import.meta.server) return makeSession(chatId)
	let session = sessions.value[chatId]
	if (!session) {
		const scope = effectScope(true)
		const made = scope.run(() => makeSession(chatId))!
		session = { ...made, scope, pages: 0 }
		sessions.value = { ...sessions.value, [chatId]: session }
		scope.run(() => watch(made.answers.busy, busy => !busy && release(chatId)))
	}
	session.pages++
	onScopeDispose(() => {
		session.pages--
		release(chatId)
	})
	return session
}
