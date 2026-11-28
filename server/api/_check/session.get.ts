import { defineEventHandler, getQuery, sendRedirect } from 'nuxt/server'
import { db, schema } from 'hub:db'
import { eq } from 'drizzle-orm'

// Throwaway (20.2 live run): signs this browser in as a member, made if missing.
export default defineEventHandler(async (event) => {
	const username = String(getQuery(event).username)
	const [found] = await db.select().from(schema.user).where(eq(schema.user.username, username))
	const user = found ?? (await db.insert(schema.user).values({ githubId: -Date.now(), username, name: username }).returning())[0]!
	await replaceUserSession(event, { user: { id: user.id, role: user.role, username: user.username, name: user.name, avatar: user.avatarUrl } })
	return sendRedirect(event, '/')
})
