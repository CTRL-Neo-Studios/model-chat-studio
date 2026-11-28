import { createError, defineEventHandler, readValidatedBody } from 'nuxt/server'
import { db } from 'hub:db'
import { z } from 'zod'
import { adminAbilities } from '#shared/abilities/adminAbilities'
import { authorize } from '#server/utils/core/authorize'
import { sealSecret } from '#server/utils/core/secrets'
import { adminSettingsView, getSetting, setSettings, type InferencePlatformId, type PlatformConfig, type SettingValue } from '#server/utils/core/settings'
import { platformAdapters, platformCapabilities } from '#server/utils/inference'
import { SEARCH_PROVIDERS, type SearchProviderId } from '#shared/utils/search'
import { assertSearchKey } from '#server/utils/search/providers'

// For each field: absent leaves it alone, `null` clears it.
const platformPatch = z.object({
	apiKey: z.string().trim().min(1).nullable(),
	defaultModel: z.string().min(1).nullable(),
	titleModel: z.string().min(1).nullable(),
	sttModel: z.string().min(1).nullable(),
	speechModel: z.string().min(1).nullable(),
	speechVoice: z.string().min(1).nullable(),
	imageModel: z.string().min(1).nullable(),
	decisionModel: z.string().min(1).nullable(),
}).partial().strict()

const searchKey = z.string().trim().min(1).nullable()

const bodySchema = z.object({
	signupMode: z.enum(['invite', 'open', 'closed']),
	safetyCheck: z.boolean(),
	defaultMonthlyBudgetUsd: z.number().nonnegative().nullable(),
	inferencePlatform: z.enum(['openrouter', 'deepseek']).nullable(),
	maxChatModels: z.number().int().min(1).max(12),
	maxRegenerations: z.number().int().min(1).max(1000),
	maxRetries: z.number().int().min(0).max(10),
	platforms: z.object({ openrouter: platformPatch, deepseek: platformPatch }).partial().strict(),
	webSearch: z.object({
		provider: z.enum(SEARCH_PROVIDERS).nullable(),
		/** Each provider's new key; `null` removes it. */
		keys: z.object({ tavily: searchKey, exa: searchKey, perplexity: searchKey }).partial().strict(),
	}).partial().strict(),
}).partial().strict()

export default defineEventHandler(async (event) => {
	await authorize(event, adminAbilities().manageSettings)
	const { platforms, webSearch, ...general } = await readValidatedBody(event, bodySchema)

	// Check every new key before writing anything, so a rejected key changes nothing.
	const configs: Partial<Record<`inference.${InferencePlatformId}`, PlatformConfig>> = {}
	for (const [id, patch] of Object.entries(platforms ?? {}) as [InferencePlatformId, z.infer<typeof platformPatch>][]) {
		const { apiKey, ...fields } = patch
		const current = await getSetting(db, `inference.${id}`)
		let sealedKey = current.apiKey
		if (apiKey) {
			const accepted = await platformAdapters[id].checkKey(apiKey).catch(() => {
				throw createError({ status: 502, statusText: `Could not reach ${id} to check the key` })
			})
			if (!accepted) throw createError({ status: 400, statusText: `${id} rejected this API key` })
			sealedKey = await sealSecret(apiKey)
		}
		else if (apiKey === null) {
			sealedKey = undefined
		}
		// `undefined` fields are left out when the value is stored as JSON.
		const cleared = Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, value ?? undefined]))
		const config: PlatformConfig = { ...current, ...cleared, apiKey: sealedKey }
		configs[`inference.${id}`] = config
	}

	// The search API: the provider (`null` is none) and each provider's key, new ones checked first.
	let search: SettingValue<'webSearch'> | undefined
	if (webSearch) {
		const current = await getSetting(db, 'webSearch')
		const keys = { ...current.keys }
		for (const [id, key] of Object.entries(webSearch.keys ?? {}) as [SearchProviderId, string | null][]) {
			if (key) {
				await assertSearchKey(id, key)
				keys[id] = await sealSecret(key)
			}
			// `undefined` is left out when the value is stored as JSON.
			else keys[id] = undefined
		}
		search = { provider: webSearch.provider === undefined ? current.provider : webSearch.provider, keys }
	}

	await setSettings(db, { ...general, ...configs, ...(search && { webSearch: search }) })

	return { ...await adminSettingsView(db), capabilities: platformCapabilities }
})
