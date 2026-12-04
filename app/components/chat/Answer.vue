<script setup lang="ts">
import type { UIMessage } from 'ai'
import type { LaneColor } from '#shared/utils/chat'
import type { ChatMessage, PendingAnswer } from '~/composables/useLaneAnswers'

/** One model's answer to a message: as a card with the model's label when several answer, or plain. */
const props = defineProps<{
	label: { name: string, color: LaneColor | null }
	/** The lane's Character's avatar. */
	avatar?: string
	message?: ChatMessage
	pending?: PendingAnswer
	card: boolean
	/** The owner or an editor: stop, retry, versions and the actions. */
	canWrite: boolean
	editing: boolean
	vote: boolean | null
	/** Off for answers of a model that was removed from the chat. */
	regenerable: boolean
	/** Every version's id when the answer has several, oldest first. */
	versions?: string[]
	/** Something in the chat is being written: versions do not switch meanwhile. */
	busy: boolean
}>()

const emit = defineEmits<{
	regenerate: []
	stop: []
	dismiss: []
	edit: [message: UIMessage]
	delete: [message: UIMessage]
	vote: [message: UIMessage, isUpvoted: boolean]
	save: [message: UIMessage, text: string, resend: boolean]
	cancelEdit: []
	/** Show another version of this answer. */
	show: [id: string]
}>()

const streaming = computed(() => props.pending?.status === 'streaming')
const writing = computed(() => props.pending?.status === 'submitted' || streaming.value)
// A group speaker still waiting for its turn in the round.
const queued = computed(() => props.pending?.status === 'queued')
// Anyone signed in who reads the chat may listen (and pays for it); guests reading by link may not.
const { loggedIn } = useUserSession()
</script>

<template>
	<div :class="card ? 'flex flex-col min-w-0 rounded-lg border border-default bg-default' : 'flex flex-col min-w-0'">
		<!-- A single model's answer has a header only when its Character has a face. -->
		<div v-if="card || avatar" :class="card ? 'flex items-center gap-2 h-10 px-3 border-b border-default' : 'flex items-center gap-2 mb-1'">
			<LaneDot :color="label.color" :avatar="avatar" :avatar-class="card ? 'size-6' : 'size-7'" />
			<span class="text-sm font-medium text-highlighted truncate">{{ label.name }}</span>
			<UButton
				v-if="(writing || queued) && canWrite"
				icon="i-lucide-square"
				size="xs"
				color="neutral"
				variant="ghost"
				class="ms-auto"
				aria-label="Stop this answer"
				@click="emit('stop')"
			/>
		</div>

		<div :class="card ? 'px-3 py-2 min-w-0' : 'min-w-0'">
			<!-- Until the first text arrives; the answer starts (empty) before the platform replies, e.g. while a call is retried. -->
			<div v-if="writing && !message?.parts.length" class="flex items-center gap-1.5 py-1">
				<ChatIndicator />
				<UChatShimmer text="Thinking..." class="text-sm" />
			</div>
			<p v-else-if="queued && !message" class="py-1 text-sm text-muted">
				Answers after the ones above
			</p>
			<!-- No answer and none coming: e.g. a reload stopped it before anything was saved. -->
			<div v-else-if="!message && !pending" class="flex items-center gap-2 py-1 text-sm text-muted">
				<span>No answer.</span>
				<UButton v-if="canWrite && regenerable" label="Answer" icon="i-lucide-play" size="xs" color="neutral" variant="soft" @click="emit('regenerate')" />
			</div>

			<ChatMessageContent
				v-if="message"
				:message="message"
				:streaming="streaming"
				:editing="editing"
				@save="(msg, text, resend) => emit('save', msg, text, resend)"
				@cancel-edit="emit('cancelEdit')"
			/>

			<UAlert
				v-if="pending?.status === 'error'"
				:title="message ? 'The new answer failed; this is the earlier one.' : 'This model could not answer.'"
				:description="pending.error"
				icon="i-lucide-alert-circle"
				color="error"
				variant="subtle"
				class="mt-2"
				:actions="canWrite ? [{ label: 'Retry', color: 'error', variant: 'solid', size: 'xs', onClick: () => emit('regenerate') }, { label: 'Dismiss', color: 'error', variant: 'link', size: 'xs', onClick: () => emit('dismiss') }] : undefined"
			/>
		</div>

		<div v-if="(canWrite || loggedIn) && message" :class="['flex items-center gap-0.5', card ? 'px-1.5 pb-1.5' : 'mt-1 -ms-1.5']">
			<!-- The answer's versions; the version shown is the one the models read from then on. -->
			<ChatSwitch v-if="canWrite && versions && versions.length > 1 && !writing && !editing" :ids="versions" :current="message.id" noun="version" :disabled="busy" @show="id => emit('show', id)" />
			<ChatReadAloud v-if="!writing && !editing" :message="message" />
			<ChatMessageActions
				v-if="canWrite"
				:message="message"
				:streaming="writing"
				:editing="editing"
				:vote="vote"
				:regenerable="regenerable"
				@vote="(msg, up) => emit('vote', msg, up)"
				@edit="msg => emit('edit', msg)"
				@delete="msg => emit('delete', msg)"
				@regenerate="emit('regenerate')"
			/>
		</div>
	</div>
</template>
