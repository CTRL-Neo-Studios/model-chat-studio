# Milestone 22: an answer keeps showing when you leave the chat and come back

Status: planned (2026-12-04), not built. Follows `milestone-21-content-editing.md`. No migration, no server change.

Goal: a member who opens another page of the app while an answer is being written comes back to that answer still being written, live, with Stop; or to the finished answer. Today they come back to a frozen piece of it that looks stopped.

## 1. What happens today (reproduced 2026-12-04)

Dev, two models, a long answer; left for the Content page mid-answer, came back with Back after 4 seconds.

- Leaving stops nothing. The request goes on, and the server saves the whole answer when it ends.
- The page that comes back is a new one. It starts from the cached chat, which stopped following the answer when the old page went away: both answers showed only "Thought", with Regenerate, Edit and Delete and no Stop. It stayed that way after the server had finished, until a reload.
- Regenerate on a frozen answer was accepted: a second paid run beside the first, both saved, as two versions.
- Not run, from the code: Edit and Delete on a frozen answer ask for a message that is saved only when it ends ("Message not found").

Cause: the chat's live state (its messages, versions and the answers being written) belongs to the page component. The request outlives the component; the state it writes into is no longer shown, and nothing copies it to the cache.

## 2. Decisions (asked 2026-12-04)

- **Leaving the chat page:** the answer keeps being written, and coming back shows it live, as if the member had stayed.
- **While away:** a small spinner on that chat in the sidebar.
- **Refresh or closing the tab:** as today. The request ends with the page, so the answer stops and what was written is kept. Asked twice, since a note said "consider refresh as well": left as it is.

## 3. What changes

| Where | Change |
| --- | --- |
| Coming back mid-answer | The answer is shown as it is now and keeps growing, with Stop. No Regenerate, Edit or Delete on it until it ends, as on a page that never left. |
| Coming back after it ended | The finished answer, with its footer. |
| Sidebar | A spinner on each chat that has an answer being written, wherever the member is. |
| Deleting such a chat, or leaving a temporary chat | Its answers are stopped first. |
| A group round | Goes on while the member is away: the next speakers still answer in turn. |

## 4. How

- **`app/composables/useChatSession.ts` (new):** a chat's live state, kept outside the page while it is needed. One session per chat id, in a module-level record: the messages, versions, branches and authors, the `useLaneAnswers` instance, and the watcher that copies them to the cached chat (`writeBack`, moved here), all made in a detached `effectScope`.
  - A page that opens takes the chat's session if there is one, else makes one from the cached chat.
  - A page that closes drops the session, unless an answer is being written. Then the session stays, and drops itself once nothing is being written, after a last copy to the cache.
  - `liveChatIds`: the ids of the sessions with an answer being written, for the sidebar.
  - `stopChatSession(id)`: stops its answers and drops it.
- **`ChatView`:** uses the session's state where it now makes its own. What belongs to the page stays in it: the prompt, editing, dialogs, toasts.
  - What `useLaneAnswers` asks the page (`inTurn`, `keepPreviousOnStop`, the round's order) is read from the query cache, not from the page's computeds, which stop when the page closes.
  - A message refused because the chat moved on is handed back to the prompt. With no page open, the session keeps it and the next page hands it back.
  - The first-answer start on mount (`firstAnswer` stays in the history entry, so Back runs it again) is skipped when the session is already writing. Today, leaving a new chat before its first text and coming back starts a second run.
- **`SidebarChats.vue`:** the spinner, from `liveChatIds`.
- **`useChatActions.deleteChat` and `temporary.vue`'s `discard`:** call `stopChatSession`.
- Not `keepalive` on the chat page, which would keep the whole page alive: every chat opened would stay in memory with its keyboard shortcuts and window listeners still running while hidden, and a page pushed out of the cache mid-answer would bring the problem back.

## 5. Phases

| Phase | Builds | Done when |
| --- | --- | --- |
| 22.1 | The session, the page using it, the cache following, the sidebar spinner, stopping on delete and discard | In Chromium, on both platforms where the platform matters (cases 1 and 2): (1) leave mid-answer, come back: the answer is live with Stop, grows and ends with its footer; one answer per lane is saved, not two; (2) leave, wait for the end, come back: the finished answer; (3) the sidebar spinner shows while away and goes when it ends; (4) Stop after coming back stops it, and the stopped answer is saved; (5) a new chat left before its first text and reopened with Back: one run per lane; (6) a group chat left during its first speaker: the round finishes, and coming back mid-round shows who is writing and who waits; (7) deleting the chat from the sidebar while it writes stops the request, with no error toast; (8) leaving a temporary chat mid-answer stops and deletes it; (9) chat B opened while chat A writes: B is untouched, A has the spinner, and opening A shows it live; (10) a reload mid-answer: the answer is stopped and kept, as before. Typecheck, lint, tests |

No smoke step: the smoke run drives the API, which does not change.

## 6. Ceilings

- A refresh, or closing the tab, still stops the answer (decided). Finishing on the server regardless needs the server to write without a listener, a route for Stop, and a way for the reloaded page to find the answer.
- Another tab or device does not see an answer being written, only the saved one.
- An answer that ends while the member is elsewhere gives no notice beyond the spinner going.
- Sessions live in the browser tab's memory: one per chat with an answer being written, dropped when it ends.
