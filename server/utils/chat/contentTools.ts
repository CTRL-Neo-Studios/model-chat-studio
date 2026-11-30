import { createError } from 'nuxt/server'
import { and, eq } from 'drizzle-orm'
import { tool, type UIMessage } from 'ai'
import { z } from 'zod'
// Relative, not `hub:db` or `#shared`, so this module also loads in `bun test`.
import * as tables from '../../db/schema'
import type { Db } from '../core/settings'
import { findCharacter, listCharacters } from './characters'
import { characterProposalSchema, type ProposalOutput, type ProposedFields, resolveProposal } from '../../../shared/utils/characterProposal'

const READ_LIMIT = 20_000
const TEXTS = ['instructions', 'examples', 'note', 'creatorNotes'] as const

type CharacterRow = typeof tables.character.$inferSelect
const fieldsOf = ({ name, color, instructions, greetings, examples, note, creatorNotes, tags }: CharacterRow): ProposedFields =>
	({ name, color, instructions, greetings, examples, note, creatorNotes, tags })

/** Why the model may not propose changes to a Character: an instance one, or one in this chat. */
function readOnly(character: { id: string, ownerId: string | null }, protectedIds: string[]) {
	if (character.ownerId === null) return 'an instance Character: it can be read, not changed'
	if (protectedIds.includes(character.id)) return 'in this chat: it can be read, not changed, unless the user turns on "Let Characters change themselves"'
	return undefined
}

/** A text cut to what one read returns, saying how to read the rest. */
const cut = (text: string, field?: string) => text.length <= READ_LIMIT
	? text
	: `${text.slice(0, READ_LIMIT)}\n[… ${text.length - READ_LIMIT} more characters${field ? `: read_character with field "${field}" and offset ${READ_LIMIT}` : ''}]`

/**
 * The tools a model gets with a chat's "Content editing" on (milestone 21): read the member's Characters and the
 * instance ones, and propose a new Character or changes to one of the member's. A proposal is only checked here;
 * the member applies it (`applyProposal`). `protectedIds` are the Characters the model may read and not change.
 * Problems go back to the model as `{ error }`, so it can try again.
 */
export function contentTools(db: Db, input: { userId: string, protectedIds: string[] }) {
	/** One of the member's Characters or an instance one; anyone else's is not found. */
	const find = async (id: string) => {
		const found = await findCharacter(db, id)
		return found && (found.ownerId === null || found.ownerId === input.userId) ? found : undefined
	}
	const missing = (id: string) => ({ error: `No Character with id ${id}: list_characters shows them.` })

	return {
		list_characters: tool({
			description: 'Lists the user\'s Characters, then the instance ones every member can use: their id, name and tags, and why one can only be read.',
			inputSchema: z.object({}),
			execute: async () => ({
				characters: (await listCharacters(db, input.userId)).map((character) => {
					const why = readOnly(character, input.protectedIds)
					return { id: character.id, name: character.name, tags: character.tags, ...(why && { readOnly: why }) }
				}),
			}),
		}),
		read_character: tool({
			description: `Reads a Character's fields. A text over ${READ_LIMIT} characters is cut: read the rest with field and offset.`,
			inputSchema: z.object({
				id: z.string(),
				field: z.enum(TEXTS).optional().describe('Read only this text, from offset.'),
				offset: z.number().int().min(0).optional(),
			}),
			execute: async ({ id, field, offset = 0 }) => {
				const character = await find(id)
				if (!character) return missing(id)
				if (field) {
					const text = character[field]
					const end = offset + READ_LIMIT
					return { id, name: character.name, field, offset, text: text.slice(offset, end), totalLength: text.length, ...(end < text.length && { nextOffset: end }) }
				}
				const why = readOnly(character, input.protectedIds)
				return {
					id, name: character.name, color: character.color, tags: character.tags,
					instructions: cut(character.instructions, 'instructions'),
					// ponytail: a greeting over the limit is cut with no way to read the rest; add `greeting` + offset if cards need it.
					greetings: character.greetings.map(greeting => cut(greeting)),
					examples: cut(character.examples, 'examples'),
					note: cut(character.note, 'note'),
					creatorNotes: cut(character.creatorNotes, 'creatorNotes'),
					...(why && { readOnly: why }),
				}
			},
		}),
		propose_character: tool({
			description: 'Proposes a new Character (leave out id), or changes to one of the user\'s. Nothing changes until the user presses Create or Apply under the proposal.',
			inputSchema: characterProposalSchema,
			execute: async (proposal): Promise<ProposalOutput | { error: string }> => {
				let current: ProposedFields | null = null
				if (proposal.id) {
					const character = await find(proposal.id)
					if (!character) return missing(proposal.id)
					const why = readOnly(character, input.protectedIds)
					if (why) return { error: `“${character.name}” is ${why}.` }
					current = fieldsOf(character)
				}
				const resolved = resolveProposal(current, proposal)
				return 'error' in resolved ? { error: resolved.error } : { name: resolved.fields.name }
			},
		}),
	}
}

type ToolPart = { type: string, toolCallId?: string, state?: string, input?: unknown, output?: unknown }

/** An answer's parts as saved: a Character read keeps its id and name, not its text, as a page read does. */
export function withoutCharacterText<T extends UIMessage['parts'][number]>(parts: T[]): T[] {
	return parts.map((part) => {
		const { output } = part as ToolPart
		if (part.type !== 'tool-read_character' || typeof output !== 'object' || output === null || !('name' in output) || !('id' in output)) return part
		return { ...part, output: { id: output.id, name: output.name, text: 'Not kept after the answer: read the Character again for its text.' } }
	})
}

/**
 * Applies a proposal the model made in an answer: the chat owner pressed Create or Apply. Its edits are made again on
 * the Character as it is now; one that no longer fits refuses it (409). The Character and the answer's part (marked
 * `applied`) are written together. Returns the Character's id and the answer's parts.
 */
export async function applyProposal(db: Db, input: { userId: string, chatId: string, messageId: string, toolCallId: string }) {
	return await db.transaction(async (tx) => {
		const [message] = await tx.select({ id: tables.message.id, parts: tables.message.parts }).from(tables.message)
			.where(and(eq(tables.message.id, input.messageId), eq(tables.message.chatId, input.chatId)))
			.for('update')
		const index = message?.parts.findIndex(part => part.type === 'tool-propose_character' && (part as ToolPart).toolCallId === input.toolCallId) ?? -1
		const part = index === -1 ? undefined : message!.parts[index] as ToolPart
		const output = part?.state === 'output-available' ? part.output as ProposalOutput | { error: string } : undefined
		if (!output || 'error' in output) throw createError({ status: 404, statusText: 'Proposal not found' })
		if (output.applied) throw createError({ status: 409, statusText: 'This proposal was already applied.' })

		const proposal = characterProposalSchema.parse(part!.input)
		let current: ProposedFields | null = null
		if (proposal.id) {
			const character = await findCharacter(tx, proposal.id)
			// The member's own only: an instance Character is refused here as anyone else's is.
			if (!character || character.ownerId !== input.userId) throw createError({ status: 404, statusText: 'Character not found' })
			current = fieldsOf(character)
		}
		const resolved = resolveProposal(current, proposal)
		if ('error' in resolved) {
			throw createError(resolved.stale ? { status: 409, statusText: 'The Character changed since this was proposed. Ask again.' } : { status: 400, statusText: resolved.error })
		}
		const [written] = proposal.id
			? await tx.update(tables.character).set({ ...resolved.fields, updatedAt: new Date() }).where(eq(tables.character.id, proposal.id)).returning({ id: tables.character.id })
			: await tx.insert(tables.character).values({ ...resolved.fields, ownerId: input.userId }).returning({ id: tables.character.id })
		const applied: ProposalOutput = { ...output, applied: { characterId: written!.id, at: new Date().toISOString() } }
		const parts = message!.parts.with(index, { ...part, output: applied } as UIMessage['parts'][number])
		await tx.update(tables.message).set({ parts }).where(eq(tables.message.id, message!.id))
		return { characterId: written!.id, parts }
	})
}
