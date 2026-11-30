import { createError } from 'nuxt/server'
import { and, eq, inArray } from 'drizzle-orm'
import { tool, type UIMessage } from 'ai'
import { allows } from 'nuxt-authorization/utils'
import { z } from 'zod'
// Relative, not `hub:db` or `#shared`, so this module also loads in `bun test`.
import * as tables from '../../db/schema'
import type { Db } from '../core/settings'
import { findCharacter, listCharacters, setCharacterLibraries } from './characters'
import { findLibrary, withUniqueName } from '../library/libraries'
import { libraryAbilities } from '../../../shared/abilities/libraryAbilities'
import type { User } from '../../../shared/types/db'
import { characterProposalSchema, type CharacterProposal, type ProposalOutput, type ProposedFields, type ProposedNote, proposedNoteSchema, resolveProposal } from '../../../shared/utils/characterProposal'

const READ_LIMIT = 20_000
const TEXTS = ['instructions', 'examples', 'note', 'creatorNotes'] as const
/** A Character reads at most this many libraries (`characterFieldsSchema`). */
const MAX_LIBRARIES = 5
const STALE = 'The Character changed since this was proposed. Ask again.'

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
 * A Character's lorebooks the member reads (its libraries with the lorebook switch on), in attach order: whether the
 * member may change them, and their notes.
 */
async function lorebooksOf(db: Db, user: User, libraryIds: string[]) {
	const found = await Promise.all(libraryIds.map(id => findLibrary(db, id)))
	const books = []
	for (const library of found) {
		if (!library?.lorebook?.on || !await allows(libraryAbilities().readLibrary, user, library)) continue
		books.push({ id: library.id, name: library.name, editable: await allows(libraryAbilities().editFiles, user, library) })
	}
	const notes = books.length
		? await db.select({ id: tables.libraryEntry.id, libraryId: tables.libraryEntry.libraryId, parentId: tables.libraryEntry.parentId, name: tables.libraryEntry.name, tags: tables.libraryEntry.tags, content: tables.libraryEntry.content, lore: tables.libraryEntry.lore })
			.from(tables.libraryEntry)
			.where(and(inArray(tables.libraryEntry.libraryId, books.map(book => book.id)), eq(tables.libraryEntry.kind, 'note')))
		: []
	return books.map(book => ({ ...book, notes: notes.filter(note => note.libraryId === book.id) }))
}

type Lorebooks = Awaited<ReturnType<typeof lorebooksOf>>

/** What the model is told when a proposal does not fit; `stale` when the Character or its lorebook changed under it. */
type Problem = { error: string, stale?: boolean }
interface NotePlan {
	/** `null`: a lorebook is made for the new notes. */
	libraryId: string | null
	lorebookName?: string
	changes: (ProposedNote & { id: string })[]
	additions: ProposedNote[]
}

/**
 * Where a proposal's notes go: a new note to the Character's first lorebook the member may change, else to one made
 * for it on Apply (`libraryId` `null`); a changed note stays where it is, in a lorebook the member may change. Names
 * are unique in a folder, as the library has them.
 */
function planNotes(books: Lorebooks, notes: CharacterProposal['notes'], libraryCount: number): Problem | NotePlan {
	const target = books.find(book => book.editable)
	const changes: (ProposedNote & { id: string })[] = []
	const additions: ProposedNote[] = []
	const taken = (libraryId: string, parentId: string | null, name: string, except?: string) =>
		books.some(book => book.id === libraryId && book.notes.some(note => note.parentId === parentId && note.name === name && note.id !== except))
	for (const [index, raw] of (notes ?? []).entries()) {
		const where = `Note ${index + 1} (“${raw.name}”)`
		const checked = proposedNoteSchema.safeParse(raw)
		if (!checked.success) return { error: `${where}: ${checked.error.issues.map(issue => `${issue.path.join('.') || 'note'}: ${issue.message}`).join('; ')}` }
		const note = checked.data
		if (note.id) {
			const book = books.find(book => book.notes.some(entry => entry.id === note.id))
			const entry = book?.notes.find(entry => entry.id === note.id)
			if (!book || !entry) return { error: `${where}: no note with id ${note.id} in this Character's lorebooks; read_character lists them.`, stale: true }
			if (!book.editable) return { error: `${where}: it is in “${book.name}”, a library the user can only read.` }
			if (taken(book.id, entry.parentId, note.name, entry.id)) return { error: `${where}: its folder already has a note with that name.`, stale: true }
			changes.push({ ...note, id: note.id })
		}
		else {
			if ((target && taken(target.id, null, note.name)) || additions.some(added => added.name === note.name)) return { error: `${where}: the lorebook already has a note with that name.`, stale: true }
			additions.push(note)
		}
	}
	if (additions.length && !target && libraryCount >= MAX_LIBRARIES) return { error: `The Character already reads ${MAX_LIBRARIES} libraries, so no lorebook can be made for its new notes.` }
	return { libraryId: target?.id ?? null, lorebookName: target?.name, changes, additions }
}

/** A proposal checked against the Character as it is: its fields, and where its notes go. */
function checkProposal(current: (CharacterRow & { libraryIds: string[] }) | null, books: Lorebooks, proposal: CharacterProposal): Problem | { fields: ProposedFields, notes: NotePlan } {
	const resolved = resolveProposal(current && fieldsOf(current), proposal)
	if ('error' in resolved) return resolved
	const notes = planNotes(books, proposal.notes, current?.libraryIds.length ?? 0)
	if ('error' in notes) return notes
	return { fields: resolved.fields, notes }
}

/**
 * The tools a model gets with a chat's "Content editing" on (milestone 21): read the member's Characters and the
 * instance ones with their lorebooks, and propose a new Character or changes to one of the member's, with notes. A
 * proposal is only checked here; the member applies it (`applyProposal`). `protectedIds` are the Characters the model
 * may read and not change. Problems go back to the model as `{ error }`, so it can try again.
 */
export function contentTools(db: Db, input: { user: User, protectedIds: string[] }) {
	/** One of the member's Characters or an instance one; anyone else's is not found. */
	const find = async (id: string) => {
		const found = await findCharacter(db, id)
		return found && (found.ownerId === null || found.ownerId === input.user.id) ? found : undefined
	}
	const missing = (id: string) => ({ error: `No Character with id ${id}: list_characters shows them.` })

	return {
		list_characters: tool({
			description: 'Lists the user\'s Characters, then the instance ones every member can use: their id, name and tags, and why one can only be read.',
			inputSchema: z.object({}),
			execute: async () => ({
				characters: (await listCharacters(db, input.user.id)).map((character) => {
					const why = readOnly(character, input.protectedIds)
					return { id: character.id, name: character.name, tags: character.tags, ...(why && { readOnly: why }) }
				}),
			}),
		}),
		read_character: tool({
			description: `Reads a Character's fields and lists its lorebook notes. A text over ${READ_LIMIT} characters is cut: read the rest with field and offset.`,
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
				const books = await lorebooksOf(db, input.user, character.libraryIds)
				return {
					id, name: character.name, color: character.color, tags: character.tags,
					instructions: cut(character.instructions, 'instructions'),
					// ponytail: a greeting over the limit is cut with no way to read the rest; add `greeting` + offset if cards need it.
					greetings: character.greetings.map(greeting => cut(greeting)),
					examples: cut(character.examples, 'examples'),
					note: cut(character.note, 'note'),
					creatorNotes: cut(character.creatorNotes, 'creatorNotes'),
					lorebooks: books.map(book => ({
						name: book.name,
						...(!book.editable && { readOnly: 'the user can only read this library' }),
						notes: book.notes.map(note => ({ id: note.id, name: note.name, keywords: note.tags, characters: note.content?.length ?? 0, ...(note.lore?.constant && { alwaysSent: true }) })),
					})),
					...(why && { readOnly: why }),
				}
			},
		}),
		read_lorebook_note: tool({
			description: `Reads one note of a Character's lorebook, ${READ_LIMIT} characters at a time.`,
			inputSchema: z.object({ characterId: z.string(), noteId: z.string(), offset: z.number().int().min(0).optional() }),
			execute: async ({ characterId, noteId, offset = 0 }) => {
				const character = await find(characterId)
				if (!character) return missing(characterId)
				const note = (await lorebooksOf(db, input.user, character.libraryIds)).flatMap(book => book.notes).find(note => note.id === noteId)
				if (!note) return { error: `No note with id ${noteId} in ${character.name}'s lorebooks: read_character lists them.` }
				const text = note.content ?? ''
				const end = offset + READ_LIMIT
				return { id: note.id, name: note.name, keywords: note.tags, ...(note.lore?.constant && { alwaysSent: true }), offset, text: text.slice(offset, end), totalLength: text.length, ...(end < text.length && { nextOffset: end }) }
			},
		}),
		propose_character: tool({
			description: 'Proposes a new Character (leave out id), or changes to one of the user\'s, with its lorebook notes. Each call shows the user a separate proposal, so send everything for one Character at once: its fields, edits and notes together. Nothing changes until the user presses Create or Apply under the proposal.',
			inputSchema: characterProposalSchema,
			execute: async (proposal): Promise<ProposalOutput | { error: string }> => {
				const character = proposal.id ? await find(proposal.id) : null
				if (proposal.id && !character) return missing(proposal.id)
				const why = character && readOnly(character, input.protectedIds)
				if (why) return { error: `“${character!.name}” is ${why}.` }
				const checked = checkProposal(character ?? null, character ? await lorebooksOf(db, input.user, character.libraryIds) : [], proposal)
				if ('error' in checked) return { error: checked.error }
				const { notes } = checked
				return {
					name: checked.fields.name,
					...(notes.additions.length + notes.changes.length > 0 && { lorebook: notes.lorebookName ? { name: notes.lorebookName, isNew: false } : { name: lorebookName(checked.fields.name), isNew: true } }),
				}
			},
		}),
	}
}

/** The name of a lorebook made for a Character's notes, as card import names one. */
const lorebookName = (characterName: string) => `${characterName} lorebook`.slice(0, 100)

type ToolPart = { type: string, toolCallId?: string, state?: string, input?: unknown, output?: unknown }

/** An answer's parts as saved: a Character or note read keeps its id and name, not its text, as a page read does. */
export function withoutCharacterText<T extends UIMessage['parts'][number]>(parts: T[]): T[] {
	return parts.map((part) => {
		const { output } = part as ToolPart
		if ((part.type !== 'tool-read_character' && part.type !== 'tool-read_lorebook_note') || typeof output !== 'object' || output === null || !('name' in output) || !('id' in output)) return part
		return { ...part, output: { id: output.id, name: output.name, text: 'Not kept after the answer: read it again for its text.' } }
	})
}

/**
 * Applies a proposal the model made in an answer: the chat owner pressed Create or Apply. It is checked again against
 * the Character and its lorebooks as they are now; an edit or note that no longer fits refuses it (409). The
 * Character, its notes (and a lorebook made for them) and the answer's part (marked `applied`) are written together.
 * Returns the Character's id and the answer's parts.
 */
export async function applyProposal(db: Db, input: { user: User, chatId: string, messageId: string, toolCallId: string }) {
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
		const character = proposal.id ? await findCharacter(tx, proposal.id) : null
		// The member's own only: an instance Character is refused here as anyone else's is.
		if (proposal.id && (!character || character.ownerId !== input.user.id)) throw createError({ status: 404, statusText: 'Character not found' })
		const books = character ? await lorebooksOf(tx, input.user, character.libraryIds) : []
		const checked = checkProposal(character ?? null, books, proposal)
		if ('error' in checked) throw createError(checked.stale ? { status: 409, statusText: STALE } : { status: 400, statusText: checked.error })
		const { fields, notes } = checked

		const [written] = character
			? await tx.update(tables.character).set({ ...fields, updatedAt: new Date() }).where(eq(tables.character.id, character.id)).returning({ id: tables.character.id })
			: await tx.insert(tables.character).values({ ...fields, ownerId: input.user.id }).returning({ id: tables.character.id })
		const characterId = written!.id

		let libraryId = notes.libraryId
		if (notes.additions.length && !libraryId) {
			const [library] = await tx.insert(tables.library).values({ ownerId: input.user.id, name: lorebookName(fields.name), lorebook: { on: true } }).returning({ id: tables.library.id })
			libraryId = library!.id
			await setCharacterLibraries(tx, characterId, [...(character?.libraryIds ?? []), libraryId])
		}
		if (notes.additions.length) {
			await withUniqueName(tx.insert(tables.libraryEntry).values(notes.additions.map(note => ({
				libraryId: libraryId!, parentId: null, kind: 'note' as const, name: note.name, tags: note.keywords, content: note.content,
				lore: note.alwaysSent ? { constant: true } : null, createdBy: input.user.id,
			}))))
		}
		for (const note of notes.changes) {
			const lore = books.flatMap(book => book.notes).find(entry => entry.id === note.id)?.lore
			// A changed note keeps its other lorebook options; `alwaysSent` left out keeps "always sent" as it was.
			await withUniqueName(tx.update(tables.libraryEntry)
				.set({ name: note.name, tags: note.keywords, content: note.content, searchText: null, updatedAt: new Date(), ...(note.alwaysSent !== undefined && { lore: { ...lore, constant: note.alwaysSent } }) })
				.where(eq(tables.libraryEntry.id, note.id)))
		}

		const applied: ProposalOutput = { ...output, applied: { characterId, at: new Date().toISOString() } }
		const parts = message!.parts.with(index, { ...part, output: applied } as UIMessage['parts'][number])
		await tx.update(tables.message).set({ parts }).where(eq(tables.message.id, message!.id))
		return { characterId, parts }
	})
}
