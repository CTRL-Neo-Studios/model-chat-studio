import { defineEventHandler, getRouterParam } from 'nuxt/server'
import { db } from 'hub:db'
import { requireChat } from '#server/utils/chat/access'
import { useServerAuth } from '#server/utils/core/useServerAuth'
import { applyProposal } from '#server/utils/chat/contentTools'

/** The chat's owner presses Create or Apply under a Character the model proposed (milestone 21). Returns the answer's parts. */
export default defineEventHandler(async (event) => {
	const chat = await requireChat(event, 'manageChat')
	const user = await useServerAuth().requireUser(event)
	return await applyProposal(db, {
		userId: user.id,
		chatId: chat.id,
		messageId: getRouterParam(event, 'messageId', { decode: true })!,
		toolCallId: getRouterParam(event, 'toolCallId', { decode: true })!,
	})
})
