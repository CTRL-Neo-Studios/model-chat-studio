<script setup lang="ts">
import { type CharacterProposal, PROPOSED_FIELD_LABELS, type ProposalOutput, type ProposedFields } from '#shared/utils/characterProposal'

/**
 * A Character the model proposed (`propose_character`, milestone 21): each field it sets and each change it makes,
 * then "Create" or "Apply" for the chat's owner. A replaced field shows the Character's current text under "Current".
 */
const props = defineProps<{
	/** The `tool-propose_character` part, as streamed or stored. */
	invocation: { state: string, toolCallId: string, input?: unknown, output?: unknown, errorText?: string }
	messageId: string
	/** The answer is still being written: it is saved, and can be applied, once it ends. */
	streaming: boolean
}>()

const proposals = inject(characterProposalsKey, { canApply: computed(() => false), apply: async () => null })
const { data: characters } = useQuery(charactersQuery)

// Streamed input arrives a piece at a time, so every part of it may be missing yet.
const input = computed(() => props.invocation.input as Partial<CharacterProposal> | undefined)
const output = computed(() => props.invocation.state === 'output-available' ? props.invocation.output as ProposalOutput | { error: string } | undefined : undefined)
const failure = computed(() => props.invocation.state === 'output-error' ? props.invocation.errorText ?? 'unknown error' : output.value && 'error' in output.value ? output.value.error : null)
const proposed = computed(() => output.value && !('error' in output.value) ? output.value : null)
const isNew = computed(() => !input.value?.id)
const current = computed(() => isNew.value ? undefined : characters.value?.find(character => character.id === input.value?.id))

/** The fields it sets, in the Character page's order. */
const fields = computed(() => (Object.keys(PROPOSED_FIELD_LABELS) as (keyof ProposedFields)[])
	.flatMap(key => input.value?.fields?.[key] === undefined ? [] : [{ key, value: input.value.fields[key] }]))
const currentText = (key: keyof ProposedFields) => {
	const value = current.value?.[key]
	return Array.isArray(value) ? value.join('\n\n') : value ?? ''
}

const appliedHere = ref<string | null>(null)
const appliedId = computed(() => appliedHere.value ?? proposed.value?.applied?.characterId ?? null)
const applying = ref(false)
async function apply() {
	applying.value = true
	appliedHere.value = await proposals.apply(props.messageId, props.invocation.toolCallId)
	applying.value = false
}
</script>

<template>
	<p v-if="failure" class="flex items-center gap-1.5 text-xs text-muted min-w-0">
		<UIcon name="i-lucide-circle-alert" class="size-3.5 shrink-0" />
		<span class="truncate">Proposal not accepted: {{ failure }}</span>
	</p>
	<p v-else-if="!proposed" class="flex items-center gap-1.5 text-xs text-muted min-w-0">
		<UIcon name="i-lucide-loader-circle" class="size-3.5 shrink-0 animate-spin" />
		<span class="truncate">Writing a Character{{ input?.fields?.name ? `: ${input.fields.name}` : '…' }}</span>
	</p>
	<div v-else class="my-2 flex flex-col gap-3 rounded-lg border border-default p-3 max-w-2xl">
		<div class="flex items-center gap-2 min-w-0">
			<UIcon name="i-lucide-drama" class="size-4 shrink-0 text-muted" />
			<p class="text-sm font-medium truncate">
				{{ isNew ? `New Character “${proposed.name}”` : `Changes to “${proposed.name}”` }}
			</p>
			<UBadge v-if="appliedId" :label="isNew ? 'Created' : 'Applied'" color="success" variant="subtle" size="sm" />
		</div>

		<div v-for="field in fields" :key="field.key" class="flex flex-col gap-1">
			<p class="text-xs font-medium text-muted">
				{{ PROPOSED_FIELD_LABELS[field.key] }}
			</p>
			<div v-if="field.key === 'tags'" class="flex flex-wrap gap-1">
				<UBadge v-for="tag in field.value as string[]" :key="tag" :label="tag" color="neutral" variant="subtle" size="sm" />
			</div>
			<ol v-else-if="field.key === 'greetings'" class="flex flex-col gap-2 list-decimal ps-5 text-sm">
				<li v-for="(greeting, index) in field.value as string[]" :key="index" class="whitespace-pre-wrap">
					{{ greeting }}
				</li>
			</ol>
			<p v-else class="text-sm whitespace-pre-wrap max-h-64 overflow-y-auto">
				{{ field.value ?? 'None' }}
			</p>
			<UCollapsible v-if="current && !appliedId && field.key !== 'name' && currentText(field.key)">
				<UButton label="Current" color="neutral" variant="link" size="xs" trailing-icon="i-lucide-chevron-down" class="px-0" />
				<template #content>
					<p class="text-sm text-muted whitespace-pre-wrap max-h-64 overflow-y-auto">
						{{ currentText(field.key) }}
					</p>
				</template>
			</UCollapsible>
		</div>

		<div v-for="(edit, index) in input?.edits ?? []" :key="`edit-${index}`" class="flex flex-col gap-1">
			<p class="text-xs font-medium text-muted">
				{{ PROPOSED_FIELD_LABELS[edit.field] }}: a change
			</p>
			<p class="text-sm whitespace-pre-wrap line-through text-error">
				{{ edit.find }}
			</p>
			<p class="text-sm whitespace-pre-wrap text-success">
				{{ edit.replace }}
			</p>
		</div>

		<div v-if="input?.notes?.length" class="flex flex-col gap-2">
			<p class="text-xs font-medium text-muted">
				Lorebook notes{{ proposed.lorebook ? (proposed.lorebook.isNew ? `, in a new lorebook “${proposed.lorebook.name}”` : `, in “${proposed.lorebook.name}”`) : '' }}
			</p>
			<div v-for="(note, index) in input.notes" :key="`note-${index}`" class="flex flex-col gap-1 rounded-md bg-elevated/50 p-2">
				<div class="flex flex-wrap items-center gap-1">
					<span class="text-sm font-medium">{{ note.name }}</span>
					<UBadge :label="note.id ? 'Changed' : 'New'" color="neutral" variant="outline" size="sm" />
					<UBadge v-if="note.alwaysSent" label="Always sent" color="neutral" variant="outline" size="sm" />
					<UBadge v-for="keyword in note.keywords ?? []" :key="keyword" :label="keyword" color="neutral" variant="subtle" size="sm" />
				</div>
				<p class="text-sm whitespace-pre-wrap max-h-48 overflow-y-auto">
					{{ note.content }}
				</p>
			</div>
		</div>

		<div class="flex flex-wrap items-center gap-2">
			<UButton
				v-if="appliedId"
				:to="`/content/characters/${appliedId}`"
				label="Open the Character"
				icon="i-lucide-external-link"
				color="neutral"
				variant="subtle"
				size="sm"
			/>
			<template v-else-if="proposals.canApply.value">
				<UButton :label="isNew ? 'Create' : 'Apply'" icon="i-lucide-check" size="sm" :loading="applying" :disabled="streaming" @click="apply" />
				<span class="text-xs text-muted">Nothing changes until you press {{ isNew ? 'Create' : 'Apply' }}.</span>
			</template>
			<span v-else class="text-xs text-muted">Not applied.</span>
		</div>
	</div>
</template>
