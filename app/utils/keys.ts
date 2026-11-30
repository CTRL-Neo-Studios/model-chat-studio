import type { ComputedRef, InjectionKey } from 'vue'

/** The chat's libraries the reader may add files to, provided by `ChatView` for the images in its answers. */
export const chatLibrariesKey: InjectionKey<ComputedRef<{ id: string, name: string }[]>> = Symbol('chatLibraries')

/**
 * Applying a Character the model proposed (milestone 21), provided by `ChatView`: the owner's only. `apply` returns
 * the Character's id, or `null` when the server refused (the toast says why).
 */
export const characterProposalsKey: InjectionKey<{
	canApply: ComputedRef<boolean>
	apply: (messageId: string, toolCallId: string) => Promise<string | null>
}> = Symbol('characterProposals')
