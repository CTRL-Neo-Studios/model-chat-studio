import { z } from 'zod'
// Relative, so this module also loads in `bun test`.
import { characterFieldsSchema, type CharacterFields } from './character'
import { LANE_COLORS } from './chat'

/** A Character's fields a proposal can set (milestone 21): all but its libraries, which would hand out access. */
export type ProposedFields = Omit<CharacterFields, 'libraryIds'>

/** The text fields an edit can change; for `greetings`, one greeting. */
export const EDITABLE_TEXTS = ['instructions', 'examples', 'note', 'creatorNotes', 'greetings'] as const

/** How the proposal card and the model name each field. */
export const PROPOSED_FIELD_LABELS: Record<keyof ProposedFields, string> = {
	name: 'Name',
	color: 'Colour',
	instructions: 'Instructions',
	greetings: 'Greetings',
	examples: 'Example dialogue',
	note: 'Closing note',
	creatorNotes: 'Creator notes',
	tags: 'Tags',
}

/**
 * `propose_character`'s input. Plain types only: a model reads the JSON schema, and the result is checked against
 * `characterFieldsSchema` once the fields and edits are put together (`resolveProposal`).
 */
export const characterProposalSchema = z.object({
	id: z.string().optional().describe('The Character to change, from list_characters. Leave out to propose a new Character.'),
	fields: z.object({
		name: z.string(),
		color: z.enum(LANE_COLORS).nullable(),
		instructions: z.string().describe('Who the Character is and how it speaks; {{char}} is its name, {{user}} the user\'s.'),
		greetings: z.array(z.string()).describe('Possible opening messages; the first is shown first.'),
		examples: z.string().describe('Example dialogue: lines starting "{{user}}:" and "{{char}}:".'),
		note: z.string().describe('A short reminder sent after the conversation on every turn.'),
		creatorNotes: z.string().describe('Shown to people, never sent to a model.'),
		tags: z.array(z.string()),
	}).partial().optional().describe('Whole fields to set. A new Character needs at least its name and instructions.'),
	edits: z.array(z.object({
		field: z.enum(EDITABLE_TEXTS),
		find: z.string().describe('Text that appears exactly once in the field (for greetings, in one greeting).'),
		replace: z.string(),
	})).max(20).optional().describe('Small changes to a long text, instead of sending the whole field again.'),
})

export type CharacterProposal = z.infer<typeof characterProposalSchema>

/** What a valid proposal stored, and once the member pressed Create or Apply, when and on which Character. */
export interface ProposalOutput {
	name: string
	applied?: { characterId: string, at: string }
}

const EMPTY: ProposedFields = { name: '', color: null, instructions: '', greetings: [], examples: '', note: '', creatorNotes: '', tags: [] }
const fieldsSchema = characterFieldsSchema.omit({ libraryIds: true })

const count = (text: string, find: string) => text.split(find).length - 1

/**
 * The Character a proposal makes: `current` (`null` for a new one) with its fields replaced, then its edits made,
 * validated. An edit's `find` must appear exactly once; `stale` says an edit no longer fits, so the Character changed.
 */
export function resolveProposal(current: ProposedFields | null, proposal: CharacterProposal): { fields: ProposedFields } | { error: string, stale?: true } {
	const next: ProposedFields = { ...(current ?? EMPTY), ...proposal.fields }
	if (!current && !proposal.fields?.name?.trim()) return { error: 'A new Character needs a name (fields.name).' }
	for (const [index, edit] of (proposal.edits ?? []).entries()) {
		const where = `Edit ${index + 1} (${edit.field})`
		if (!edit.find) return { error: `${where}: find is empty.` }
		if (edit.field === 'greetings') {
			const hits = next.greetings.map(greeting => count(greeting, edit.find))
			const total = hits.reduce((sum, hits) => sum + hits, 0)
			if (total !== 1) return { error: `${where}: “${edit.find.slice(0, 80)}” appears ${total} times in the greetings; it must appear once.`, stale: true }
			next.greetings = next.greetings.map((greeting, at) => hits[at] ? greeting.replace(edit.find, () => edit.replace) : greeting)
		}
		else {
			const total = count(next[edit.field], edit.find)
			if (total !== 1) return { error: `${where}: “${edit.find.slice(0, 80)}” appears ${total} times in ${edit.field}; it must appear once.`, stale: true }
			next[edit.field] = next[edit.field].replace(edit.find, () => edit.replace)
		}
	}
	const valid = fieldsSchema.safeParse(next)
	if (!valid.success) return { error: valid.error.issues.map(issue => `${issue.path.join('.') || 'fields'}: ${issue.message}`).join('; ') }
	return { fields: valid.data }
}
