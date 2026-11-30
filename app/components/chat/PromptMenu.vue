<script setup lang="ts">
import type { DropdownMenuItem } from '@nuxt/ui'

const props = withDefaults(defineProps<{
	/** Whether any answering model can search the web. */
	webSearchAvailable: boolean
	/** Opens the file picker of the prompt. */
	open: () => void
	/** The chat's switches (web search, images, content editing): its owner's to change; an editor gets only the files item. */
	switches?: boolean
}>(), { switches: true })

defineShortcuts({
	meta_u: { usingInput: true, handler: () => props.open() },
})

const webSearch = defineModel<boolean | undefined>('webSearch')
/** The chat's "Images" switch. */
const images = defineModel<boolean | undefined>('images')
/** The chat's "Content editing" switch, and whether it covers the Characters in this chat (milestone 21). */
const contentEditing = defineModel<boolean | undefined>('contentEditing')
const selfEditing = defineModel<boolean | undefined>('selfEditing')

// Images are drawn on OpenRouter whichever platform answers; the switch says why when it cannot.
const { images: imagesState } = useModels()
const imagesNote = computed(() => {
	if (!imagesState.value.available) return imagesState.value.reason ?? undefined
	return 'The model draws when you ask for a picture.'
})

const items = computed<DropdownMenuItem[][]>(() => [[{
	label: 'Add files or photos',
	icon: 'i-lucide-paperclip',
	kbds: ['meta', 'U'],
	onSelect: () => props.open(),
}], props.switches
	? [
			...(props.webSearchAvailable
				? [{
						label: 'Web search',
						icon: 'i-lucide-globe',
						type: 'checkbox' as const,
						checked: !!webSearch.value,
						onUpdateChecked: (checked: boolean) => {
							webSearch.value = checked
						},
						onSelect: (e: Event) => e.preventDefault(),
					}]
				: []),
			{
				label: 'Images',
				icon: 'i-lucide-image',
				description: imagesNote.value,
				type: 'checkbox' as const,
				checked: !!images.value && imagesState.value.available,
				disabled: !imagesState.value.available,
				onUpdateChecked: (checked: boolean) => {
					images.value = checked
				},
				onSelect: (e: Event) => e.preventDefault(),
			},
			{
				label: 'Content editing',
				icon: 'i-lucide-drama',
				description: 'The model can read your Characters and propose new ones or changes. Nothing changes until you press Apply.',
				type: 'checkbox' as const,
				checked: !!contentEditing.value,
				onUpdateChecked: (checked: boolean) => {
					contentEditing.value = checked
				},
				onSelect: (e: Event) => e.preventDefault(),
			},
			...(contentEditing.value
				? [{
						label: 'Let Characters change themselves',
						icon: 'i-lucide-user-pen',
						description: 'Also the Characters in this chat. Changes show from the next message.',
						type: 'checkbox' as const,
						checked: !!selfEditing.value,
						onUpdateChecked: (checked: boolean) => {
							selfEditing.value = checked
						},
						onSelect: (e: Event) => e.preventDefault(),
					}]
				: []),
		]
	: []].filter(group => group.length))
</script>

<template>
	<UDropdownMenu
		:items="items"
		:content="{ side: 'top', align: 'start', alignOffset: -4 }"
		:ui="{ content: 'w-64', itemDescription: 'whitespace-normal' }"
		size="sm"
	>
		<UButton
			icon="i-lucide-plus"
			color="neutral"
			variant="ghost"
			size="sm"
			aria-label="Open prompt menu"
			class="data-[state=open]:bg-elevated"
		/>
	</UDropdownMenu>
</template>
