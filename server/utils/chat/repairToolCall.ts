import { InvalidToolInputError, type ToolCallRepairFunction, type ToolSet } from 'ai'

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The input as JSON, or with up to three closing brackets too many at its end taken off; `undefined` if neither. */
function parseLenient(input: string): { value: unknown, trimmed: boolean } | undefined {
	let text = input.trimEnd()
	for (let cut = 0; cut <= 3; cut++) {
		try {
			return { value: JSON.parse(text), trimmed: cut > 0 }
		}
		catch {
			if (!/[}\]]$/.test(text)) return undefined
			text = text.slice(0, -1).trimEnd()
		}
	}
	return undefined
}

/**
 * Two slips DeepSeek made writing long `propose_character` calls (milestone 21.2) are put right: a `}` too many at the
 * end, and the lorebook notes inside `fields` rather than beside them. Anything else is left to fail, and the model is
 * told why.
 */
export const repairToolCall: ToolCallRepairFunction<ToolSet> = async ({ toolCall, error }) => {
	if (!InvalidToolInputError.isInstance(error)) return null
	const parsed = parseLenient(toolCall.input)
	if (!parsed) return null
	const input = parsed.value
	if (toolCall.toolName === 'propose_character' && isObject(input) && isObject(input.fields) && Array.isArray(input.fields.notes) && input.notes === undefined) {
		const { notes, ...fields } = input.fields
		return { ...toolCall, input: JSON.stringify({ ...input, fields, notes }) }
	}
	return parsed.trimmed ? { ...toolCall, input: JSON.stringify(input) } : null
}
