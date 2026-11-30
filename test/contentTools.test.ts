import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { UIMessage } from 'ai'
import * as schema from '../server/db/schema'
import { applyProposal, contentTools, withoutCharacterText } from '../server/utils/chat/contentTools'
import { setCharacterLibraries } from '../server/utils/chat/characters'
import { characterProposalSchema, resolveProposal } from '../shared/utils/characterProposal'
import { createTestDb } from './db'
import { InvalidToolInputError } from 'ai'
import { repairToolCall } from '../server/utils/chat/repairToolCall'

test('a tool call\'s JSON with a closing bracket too many, or a proposal\'s notes inside its fields, is put right; other bad input is left to fail', async () => {
	const repair = (input: string, toolName = 'propose_character') => repairToolCall({ toolCall: { type: 'tool-call', toolCallId: 't', toolName, input }, error: new InvalidToolInputError({ toolName, toolInput: input, cause: new Error('bad') }) } as never)
	expect(await repair('{"fields":{"name":"Odette"},"notes":[{"name":"Pell"}]}}')).toMatchObject({ input: '{"fields":{"name":"Odette"},"notes":[{"name":"Pell"}]}' })
	expect(await repair('{"fields":{"name":"Odette","notes":[{"name":"Pell"}]}}')).toMatchObject({ input: '{"fields":{"name":"Odette"},"notes":[{"name":"Pell"}]}' })
	expect(await repair('{"fields":{"name":"Odette","notes":[]}}', 'chart')).toBeNull()
	expect(await repair('{"fields":{"name":"Odette"')).toBeNull()
	expect(await repair('{"fields":"not an object"}')).toBeNull()
	// Without the repair, notes inside the fields fail the call rather than being dropped.
	expect(characterProposalSchema.safeParse({ fields: { name: 'Odette', notes: [] } }).success).toBe(false)
})

const mira = { name: 'Mira', color: null, instructions: 'You are Mira. You are gruff but kind.', greetings: ['The lamp is lit.', 'Storm\'s coming.'], examples: '', note: '', creatorNotes: '', tags: ['sea'] }

test('a proposal\'s edits need their text exactly once; a field left out stays; the result is validated', () => {
	const warmer = resolveProposal(mira, { edits: [{ field: 'instructions', find: 'gruff but kind', replace: 'warm' }, { field: 'greetings', find: 'Storm', replace: 'Snow' }] })
	expect(warmer).toEqual({ fields: { ...mira, instructions: 'You are Mira. You are warm.', greetings: ['The lamp is lit.', 'Snow\'s coming.'] } })
	expect(resolveProposal(mira, { edits: [{ field: 'note', find: 'gruff', replace: 'x' }] })).toMatchObject({ stale: true })
	expect(resolveProposal(mira, { edits: [{ field: 'greetings', find: 'i', replace: 'x' }] })).toMatchObject({ stale: true })
	// Replacing text that holds `$&` keeps it as written.
	expect(resolveProposal(mira, { edits: [{ field: 'instructions', find: 'kind', replace: 'kind ($& costs)' }] })).toMatchObject({ fields: { instructions: 'You are Mira. You are gruff but kind ($& costs).' } })
	expect(resolveProposal(null, { fields: { instructions: 'Hi' } })).toMatchObject({ error: expect.stringContaining('needs a name') })
	expect(resolveProposal(null, { fields: { name: 'x'.repeat(61) } })).toMatchObject({ error: expect.stringContaining('name') })
})

async function seed() {
	const db = await createTestDb()
	const [owner, other] = await db.insert(schema.user).values([{ githubId: 1, username: 'owner' }, { githubId: 2, username: 'other' }]).returning()
	const [own, inChat, theirs, instance] = await db.insert(schema.character).values([
		{ ...mira, ownerId: owner!.id },
		{ ...mira, name: 'Lane', ownerId: owner!.id },
		{ ...mira, name: 'Theirs', ownerId: other!.id },
		{ ...mira, name: 'Everyone', ownerId: null },
	]).returning()
	const [chat] = await db.insert(schema.chat).values({ userId: owner!.id }).returning()
	return { db, owner: owner!, own: own!, inChat: inChat!, theirs: theirs!, instance: instance!, chat: chat! }
}

const call = <T>(tools: ReturnType<typeof contentTools>, name: keyof ReturnType<typeof contentTools>, input: unknown) =>
	(tools[name].execute as (input: unknown, options: unknown) => Promise<T>)(input, { toolCallId: 't', messages: [] })

test('the model reads the member\'s and the instance Characters, and may propose changes only to the member\'s own outside the chat', async () => {
	const { db, owner, own, inChat, theirs, instance } = await seed()
	const tools = contentTools(db, { user: owner, protectedIds: [inChat.id] })
	const listed = await call<{ characters: { name: string, readOnly?: string }[] }>(tools, 'list_characters', {})
	expect(listed.characters.map(character => [character.name, !!character.readOnly])).toEqual([['Lane', true], ['Mira', false], ['Everyone', true]])
	expect(await call(tools, 'read_character', { id: theirs.id })).toMatchObject({ error: expect.stringContaining('No Character') })

	expect(await call(tools, 'propose_character', { id: own.id, edits: [{ field: 'instructions', find: 'gruff', replace: 'soft' }] })).toEqual({ name: 'Mira' })
	for (const id of [inChat.id, instance.id]) expect(await call(tools, 'propose_character', { id, fields: { note: 'x' } })).toMatchObject({ error: expect.stringContaining('can be read, not changed') })
	expect(await call(tools, 'propose_character', { id: theirs.id, fields: { note: 'x' } })).toMatchObject({ error: expect.stringContaining('No Character') })
	// With "Let Characters change themselves", the chat's own are open too.
	expect(await call(contentTools(db, { user: owner, protectedIds: [] }), 'propose_character', { id: inChat.id, fields: { note: 'x' } })).toEqual({ name: 'Lane' })
})

test('applying writes the Character and marks the proposal; twice, or after the Character changed, is refused', async () => {
	const { db, owner, own, chat } = await seed()
	const proposal = (toolCallId: string, input: unknown): UIMessage['parts'][number] => ({ type: 'tool-propose_character', toolCallId, state: 'output-available', input, output: { name: 'x' } }) as UIMessage['parts'][number]
	await db.insert(schema.message).values({ id: 'answer', chatId: chat.id, role: 'assistant', parts: [
		{ type: 'text', text: 'Here.' },
		proposal('new', { fields: { name: 'Rook', instructions: 'A pirate.' } }),
		proposal('edit', { id: own.id, edits: [{ field: 'instructions', find: 'gruff', replace: 'soft' }] }),
	] })
	const apply = (toolCallId: string) => applyProposal(db, { user: owner, chatId: chat.id, messageId: 'answer', toolCallId })

	const created = await apply('new')
	const [rook] = await db.select().from(schema.character).where(eq(schema.character.id, created.characterId))
	expect([rook!.name, rook!.ownerId, rook!.instructions]).toEqual(['Rook', owner.id, 'A pirate.'])
	expect((created.parts[1] as { output: { applied: { characterId: string } } }).output.applied.characterId).toBe(created.characterId)
	await expect(apply('new')).rejects.toMatchObject({ status: 409 })

	await db.update(schema.character).set({ instructions: 'You are Mira. Rewritten by hand.' }).where(eq(schema.character.id, own.id))
	await expect(apply('edit')).rejects.toMatchObject({ status: 409, message: 'The Character changed since this was proposed. Ask again.' })
	await expect(apply('missing')).rejects.toMatchObject({ status: 404 })
})

test('notes: checked, a note in a library the member can only read refused, a new one going to the member\'s lorebook', async () => {
	const { db, owner, own } = await seed()
	const [other] = await db.insert(schema.user).values({ githubId: 3, username: 'lender' }).returning()
	const [shared, mine] = await db.insert(schema.library).values([
		{ ownerId: other!.id, name: 'Shared lore', lorebook: { on: true } },
		{ ownerId: owner.id, name: 'Mira lorebook', lorebook: { on: true } },
	]).returning()
	await db.insert(schema.libraryMember).values({ libraryId: shared!.id, userId: owner.id, role: 'viewer' })
	const [sharedNote, harbour] = await db.insert(schema.libraryEntry).values([
		{ libraryId: shared!.id, kind: 'note', name: 'Gods', tags: ['gods'], content: 'Old gods.' },
		{ libraryId: mine!.id, kind: 'note', name: 'Harbour', tags: ['harbour'], content: 'Cold water.', lore: { order: 5 } },
	]).returning()
	await setCharacterLibraries(db, own.id, [shared!.id, mine!.id])
	const tools = contentTools(db, { user: owner, protectedIds: [] })

	const read = await call<{ lorebooks: { name: string, readOnly?: string, notes: { name: string }[] }[] }>(tools, 'read_character', { id: own.id })
	expect(read.lorebooks.map(book => [book.name, !!book.readOnly, book.notes.map(note => note.name)])).toEqual([['Shared lore', true, ['Gods']], ['Mira lorebook', false, ['Harbour']]])
	expect(await call(tools, 'read_lorebook_note', { characterId: own.id, noteId: harbour!.id })).toMatchObject({ name: 'Harbour', text: 'Cold water.', totalLength: 11 })

	const propose = (notes: unknown[]) => call(tools, 'propose_character', { id: own.id, notes })
	expect(await propose([{ name: 'Lamp', keywords: ['lamp'], content: 'It never goes out.' }])).toEqual({ name: 'Mira', lorebook: { name: 'Mira lorebook', isNew: false } })
	expect(await propose([{ id: sharedNote!.id, name: 'Gods', keywords: ['gods'], content: 'New gods.' }])).toMatchObject({ error: expect.stringContaining('can only read') })
	expect(await propose([{ name: 'Harbour', keywords: ['x'], content: 'Twice.' }])).toMatchObject({ error: expect.stringContaining('already has a note with that name') })
	expect(await propose([{ name: 'Silent', keywords: [], content: 'Never sent.' }])).toMatchObject({ error: expect.stringContaining('needs keywords') })
	expect(await propose([{ name: 'a/b', keywords: ['x'], content: 'Bad name.' }])).toMatchObject({ error: expect.stringContaining('cannot contain "/"') })
	// A new Character's notes go to a lorebook made for them.
	expect(await call(tools, 'propose_character', { fields: { name: 'Rook', instructions: 'A pirate.' }, notes: [{ name: 'Ship', keywords: ['ship'], content: 'The Lucky Cutter.' }] }))
		.toEqual({ name: 'Rook', lorebook: { name: 'Rook lorebook', isNew: true } })
})

test('applying notes: a new Character gets a lorebook with them; a changed note keeps its other lorebook options', async () => {
	const { db, owner, own, chat } = await seed()
	const [book] = await db.insert(schema.library).values({ ownerId: owner.id, name: 'Mira lorebook', lorebook: { on: true } }).returning()
	const [harbour] = await db.insert(schema.libraryEntry).values({ libraryId: book!.id, kind: 'note', name: 'Harbour', tags: ['harbour'], content: 'Cold water.', lore: { order: 5 } }).returning()
	await setCharacterLibraries(db, own.id, [book!.id])
	const proposal = (toolCallId: string, input: unknown) => ({ type: 'tool-propose_character', toolCallId, state: 'output-available', input, output: { name: 'x' } }) as UIMessage['parts'][number]
	await db.insert(schema.message).values({ id: 'answer', chatId: chat.id, role: 'assistant', parts: [
		proposal('new', { fields: { name: 'Rook', instructions: 'A pirate.' }, notes: [{ name: 'Ship', keywords: ['ship', 'Cutter'], content: 'The Lucky Cutter.' }, { name: 'Rules', keywords: [], content: 'No guns at the stall.', alwaysSent: true }] }),
		proposal('note', { id: own.id, notes: [{ id: harbour!.id, name: 'Harbour', keywords: ['harbour', 'docks'], content: 'Ice in winter.', alwaysSent: true }] }),
	] })
	const apply = (toolCallId: string) => applyProposal(db, { user: owner, chatId: chat.id, messageId: 'answer', toolCallId })

	const created = await apply('new')
	const [rook] = await db.select().from(schema.character).where(eq(schema.character.id, created.characterId))
	const [lorebook] = await db.select().from(schema.library).where(eq(schema.library.name, 'Rook lorebook'))
	expect([lorebook!.ownerId, lorebook!.lorebook]).toEqual([owner.id, { on: true }])
	expect(rook && (await db.select().from(schema.characterLibrary).where(eq(schema.characterLibrary.characterId, rook.id))).map(row => row.libraryId)).toEqual([lorebook!.id])
	const notes = await db.select().from(schema.libraryEntry).where(eq(schema.libraryEntry.libraryId, lorebook!.id))
	expect(notes.map(note => [note.name, note.tags, note.content, note.lore]).sort()).toEqual([['Rules', [], 'No guns at the stall.', { constant: true }], ['Ship', ['ship', 'Cutter'], 'The Lucky Cutter.', null]])

	await apply('note')
	const [changed] = await db.select().from(schema.libraryEntry).where(eq(schema.libraryEntry.id, harbour!.id))
	expect([changed!.tags, changed!.content, changed!.lore]).toEqual([['harbour', 'docks'], 'Ice in winter.', { order: 5, constant: true }])
})

test('a saved answer keeps a Character read\'s id and name, not its text', () => {
	const read = { type: 'tool-read_character', toolCallId: 'r', state: 'output-available', input: { id: 'c' }, output: { id: 'c', name: 'Mira', instructions: 'long text' } } as UIMessage['parts'][number]
	const failed = { ...read, output: { error: 'No Character with id c' } } as UIMessage['parts'][number]
	const [kept, error] = withoutCharacterText([read, failed]) as { output: unknown }[]
	expect(kept!.output).toEqual({ id: 'c', name: 'Mira', text: 'Not kept after the answer: read it again for its text.' })
	expect(error).toBe(failed as never)
})
