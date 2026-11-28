import { createError, defineEventHandler, readValidatedBody } from 'nuxt/server'
import { db, schema } from 'hub:db'
import { z } from 'zod'
import { useServerAuth } from '#server/utils/core/useServerAuth'
import { sealSecret } from '#server/utils/core/secrets'
import { platformAdapters } from '#server/utils/inference'
import { assertSearchKey } from '#server/utils/search/providers'
import { SEARCH_PROVIDERS, type SearchProviderId } from '#shared/utils/search'

const bodySchema = z.object({
	platform: z.enum(['openrouter', 'deepseek', ...SEARCH_PROVIDERS]),
	apiKey: z.string().trim().min(1),
})

/** Stores the user's own key for a platform or a search provider. What runs on it does not count against their budget. */
export default defineEventHandler(async (event) => {
	const user = await useServerAuth().requireUser(event)
	const { platform, apiKey } = await readValidatedBody(event, bodySchema)

	if ((SEARCH_PROVIDERS as readonly string[]).includes(platform)) await assertSearchKey(platform as SearchProviderId, apiKey)
	else {
		const accepted = await platformAdapters[platform as 'openrouter' | 'deepseek'].checkKey(apiKey).catch(() => {
			throw createError({ status: 502, statusText: `Could not reach ${platform} to check the key` })
		})
		if (!accepted) throw createError({ status: 400, statusText: `${platform} rejected this API key` })
	}

	const ciphertext = await sealSecret(apiKey)
	await db.insert(schema.userApiKey).values({ userId: user.id, platform, ciphertext })
		.onConflictDoUpdate({ target: [schema.userApiKey.userId, schema.userApiKey.platform], set: { ciphertext } })
	return { platform, hasKey: true }
})
