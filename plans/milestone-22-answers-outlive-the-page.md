# Milestone 22: an answer keeps showing when you leave the chat and come back

Status: 22.1 built (2026-12-04). Follows `milestone-21-content-editing.md`. No migration, no server change.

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

Built (22.1):
- `app/composables/useChatSession.ts`: one session per chat in a module-level record (`shallowRef`), made in a detached `effectScope`: `messages`, `versions`, `branches`, `authors`, the `useLaneAnswers` instance, `movedOn` (a message handed back while no page shows the chat), and the watcher that copies the thread to the cached chat. `useChatSession(chatId)` takes the chat's session or makes one from the cache and counts the page; when the page closes the session is dropped, unless an answer is being written, then once it ends. On the server a session is the page's only. `liveChatIds` and `stopChatSession(id)` as planned. What the answers need is read from the cache: the member's `stoppedRegenerate` preference (`meQuery`), whether the chat is a group, the title.
- `ChatView` takes the thread and `answers` from the session. Its `writeBack` keeps the fields set on the page (visibility, people, settings, models). `movedOn` is handed back by whichever page shows the chat, and the first-answer start skips a chat already being answered. `SidebarChats.vue`: a spinner on chats in `liveChatIds`, in the tree (beside the pin) and in the date list (after the title). `useChatActions.deleteChat` and `temporary.vue`'s `discard` call `stopChatSession` first.
- Found on the way: an answer that ended while the member was on a page without the chat list (Content) left the chat titled "Untitled" until a reload. Invalidating the list does not read it again while nothing shows it, so the session fetches it (`queryCache.fetch(queryCache.ensure(chatsQuery))`).
- Environment, not code: this session can no longer list `~/Documents` (macOS privacy, `EPERM`). Nuxt's default `ignore` has `/vendor`, which makes Nitro's route scan crawl from `/` through `~/Documents`, so it found no server routes: the dev server answered 404 on every `/api/v1` route and the typecheck lost every route type (713 errors in files not touched). Started from the member's terminal it works if that terminal may read `~/Documents`. The checks here ran on an APFS clone of the repository in `/tmp` (`cp -Rc`), kept in step with `rsync`: there the typecheck passes with all 90 routes.
- No new tests: the session is browser state over the stream, which the checks below exercise; `useLaneAnswers` is unchanged.

Check in Chromium (admin, the clone's dev server on Node, two models), every case of section 5:
- (1) DeepSeek and OpenRouter: left for Content mid-answer, back after 3 s. Both answers were live with Stop and grew (3,782 to 6,318 characters on the page in 2.5 s), then ended with their footers; one answer per lane saved, attempt 1, no versions.
- (2) Left until the answers ended (DeepSeek on the home page, OpenRouter on Content), then came back: the finished answers with their footers, the saved text on the page, and the chat's title.
- (3) On the home page while away, the chat's row had the spinner; it went once the answers ended.
- (4) Stop on both after coming back: they stopped where they were, stayed so, and both were saved.
- (5) A new chat left as soon as its answers started, reopened with Back: two answers, attempt 1, no versions.
- (6) A group chat (Designer, Engineer) left while the Designer wrote: back mid-round, the Designer had Stop and the Engineer "Answers after the ones above". Left again: the Engineer answered while away, and both were saved in order.
- (7) Deleted from the sidebar while writing: the chat is gone (404), no spinner, only the "Chat deleted" toast, no error.
- (8) A temporary chat left for Content mid-answer: deleted on the server (404), no spinner left on the home page.
- (9) Chat B opened while chat A wrote: B had no Stop and none of A's text, A's row had the spinner, and opening A showed it live.
- (10) A reload mid-answer on a later message: nothing running after it, both answers saved as far as they had got (reasoning only, as they were). On a new chat's first message it started the answers again; fixed below.
The platform was put back to DeepSeek and the 16 test chats deleted.

Fixed after 22.1 (2026-12-04, asked): a reload while a new chat's first answers were being written started them again beside the stopped ones (two paid runs, two versions). This came before this milestone: the history entry kept "answer on arrival", and the reloaded page was read before the server saved the stopped answers.
- `ChatView` clears that mark (`history.replaceState`) as it starts the first answers, so a reload or Back never starts them twice.
- A dead end this would leave: a reload before any part arrived saves nothing, and the message had no answer and nothing to press. Under the last message of a chat that is not a group, each model that is on and has no answer, with none being written, now shows "No answer." and "Answer" (`Answer.vue`, from `slotsFor`; only for those who may write, and only once the page is mounted, so a new chat does not flash it before its answers start).
- The answers a reload stopped are saved just after the reloaded page was read, so it read "No answer" for both until the next visit. On opening, when the last message shows such a lane, the page reads the chat once more after 1.5 s (`takeIn(true)`).
- Checked in Chromium (the `/tmp` clone, DeepSeek, two models):
  - A reload while the first answers wrote showed "No answer" for half a second, then the two stopped answers (attempt 1, no versions), with nothing running.
  - A reload right after sending, before the page had started anything: the reloaded page started them once (attempt 1 each, no versions).
  - Stopped before any part, then reloaded: "No answer" and "Answer" on both; "Answer" wrote them once.
  - "No answer" never showed while a first answer or a later message streamed (polled every 150 ms).
  - Back before the first text: still one run.
- Typecheck (clone) and lint pass. The 7 test chats were deleted.

## 6. Ceilings

- A refresh, or closing the tab, still stops the answer (decided). Finishing on the server regardless needs the server to write without a listener, a route for Stop, and a way for the reloaded page to find the answer.
- Another tab or device does not see an answer being written, only the saved one.
- An answer that ends while the member is elsewhere gives no notice beyond the spinner going.
- Sessions live in the browser tab's memory: one per chat with an answer being written, dropped when it ends.
- The reloaded page reads the chat once more 1.5 s after it opens to find answers the reload stopped. A save slower than that shows "No answer" with "Answer" until the next visit; "Answer" then adds a version beside the stopped one.
- "Answer" also shows under the last message for a model turned on after that message was answered.
