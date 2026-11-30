import { expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { UIMessage } from 'ai'
import * as schema from '../server/db/schema'
import { applyProposal, contentTools, withoutCharacterText } from '../server/utils/chat/contentTools'
import { resolveProposal } from '../shared/utils/characterProposal'
import { createTestDb } from './db'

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
	const tools = contentTools(db, { userId: owner.id, protectedIds: [inChat.id] })
	const listed = await call<{ characters: { name: string, readOnly?: string }[] }>(tools, 'list_characters', {})
	expect(listed.characters.map(character => [character.name, !!character.readOnly])).toEqual([['Lane', true], ['Mira', false], ['Everyone', true]])
	expect(await call(tools, 'read_character', { id: theirs.id })).toMatchObject({ error: expect.stringContaining('No Character') })

	expect(await call(tools, 'propose_character', { id: own.id, edits: [{ field: 'instructions', find: 'gruff', replace: 'soft' }] })).toEqual({ name: 'Mira' })
	for (const id of [inChat.id, instance.id]) expect(await call(tools, 'propose_character', { id, fields: { note: 'x' } })).toMatchObject({ error: expect.stringContaining('can be read, not changed') })
	expect(await call(tools, 'propose_character', { id: theirs.id, fields: { note: 'x' } })).toMatchObject({ error: expect.stringContaining('No Character') })
	// With "Let Characters change themselves", the chat's own are open too.
	expect(await call(contentTools(db, { userId: owner.id, protectedIds: [] }), 'propose_character', { id: inChat.id, fields: { note: 'x' } })).toEqual({ name: 'Lane' })
})

test('applying writes the Character and marks the proposal; twice, or after the Character changed, is refused', async () => {
	const { db, owner, own, chat } = await seed()
	const proposal = (toolCallId: string, input: unknown): UIMessage['parts'][number] => ({ type: 'tool-propose_character', toolCallId, state: 'output-available', input, output: { name: 'x' } }) as UIMessage['parts'][number]
	await db.insert(schema.message).values({ id: 'answer', chatId: chat.id, role: 'assistant', parts: [
		{ type: 'text', text: 'Here.' },
		proposal('new', { fields: { name: 'Rook', instructions: 'A pirate.' } }),
		proposal('edit', { id: own.id, edits: [{ field: 'instructions', find: 'gruff', replace: 'soft' }] }),
	] })
	const apply = (toolCallId: string) => applyProposal(db, { userId: owner.id, chatId: chat.id, messageId: 'answer', toolCallId })

	const created = await apply('new')
	const [rook] = await db.select().from(schema.character).where(eq(schema.character.id, created.characterId))
	expect([rook!.name, rook!.ownerId, rook!.instructions]).toEqual(['Rook', owner.id, 'A pirate.'])
	expect((created.parts[1] as { output: { applied: { characterId: string } } }).output.applied.characterId).toBe(created.characterId)
	await expect(apply('new')).rejects.toMatchObject({ status: 409 })

	await db.update(schema.character).set({ instructions: 'You are Mira. Rewritten by hand.' }).where(eq(schema.character.id, own.id))
	await expect(apply('edit')).rejects.toMatchObject({ status: 409, message: 'The Character changed since this was proposed. Ask again.' })
	await expect(apply('missing')).rejects.toMatchObject({ status: 404 })
})

test('a saved answer keeps a Character read\'s id and name, not its text', () => {
	const read = { type: 'tool-read_character', toolCallId: 'r', state: 'output-available', input: { id: 'c' }, output: { id: 'c', name: 'Mira', instructions: 'long text' } } as UIMessage['parts'][number]
	const failed = { ...read, output: { error: 'No Character with id c' } } as UIMessage['parts'][number]
	const [kept, error] = withoutCharacterText([read, failed]) as { output: unknown }[]
	expect(kept!.output).toEqual({ id: 'c', name: 'Mira', text: 'Not kept after the answer: read the Character again for its text.' })
	expect(error).toBe(failed as never)
})
