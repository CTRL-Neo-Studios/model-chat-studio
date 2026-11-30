# Milestone 21: content editing (the model proposes Characters)

Status: milestone 21 built (2026-11-30): 21.1, 21.2 and 21.3. Follows `milestone-20-web-fetch.md`. No migration.

Goal: with a chat's "Content editing" switch on, the model can read the member's Characters and propose a new one or changes to one, with notes for its lorebook. The model never writes: each proposal is a card in the answer, and the member presses "Create" or "Apply". Off by default.

## 1. Decisions (asked 2026-11-30)

- **How a change applies:** never by the model. It proposes; the member applies. So a model, or a page it read, cannot rewrite a Character on its own.
- **With Web search on:** both switches may be on. The member's press is the safety net.
- **Characters in this chat:** read only, unless a second switch, "Let Characters change themselves", is on. They are the Characters on the chat's lanes and the chat's user Character. Applied changes show from the next message.
- **Covers:** Characters, and the notes of a Character's lorebook.
- **Name:** "Content editing", in the "+" menu.

Decided without asking:

- Create, read and change only: no deleting, no avatar, no attaching libraries (that hands out access).
- The member's own Characters. Instance Characters can be read, not changed, also by admins.
- Only on the chat owner's messages: in a shared chat an editor's Characters are never opened by a switch they did not turn on.
- Plugins: deferred (2026-11-30). Nothing designed or built here.

## 2. What changes

| Where | Change |
| --- | --- |
| "+" menu | "Content editing" (off): "The model can read your Characters and propose new ones or changes. Nothing changes until you press Apply." While it is on, "Let Characters change themselves" (off): "Also the Characters in this chat. Changes show from the next message." The chat owner's, like the other switches. |
| The model | `list_characters`, `read_character`, `read_lorebook_note`, and `propose_character`. Instructions explain a Character's fields (`{{char}}`, `{{user}}`, greetings, example dialogue, closing note, lorebook notes and their keywords) and that the member applies. |
| Answers | A read is one quiet line ("Read Character “Mira”"). A proposal is a card: "New Character “Mira”" or "Changes to “Mira”", each field and note shown, then "Create" or "Apply". After the press: "Created" or "Applied", with a link to the Character. |
| Later turns | A proposal's call stays as it was, with "applied" once pressed, so the model can revise a draft (changed in 21.1). A read keeps only the Character's id and name. |
| Storage | The proposal stays in the saved answer, with whether it was applied. A saved read keeps the Character's name and id, not its text. |
| Spend | Nothing beyond the answer's tokens. |

## 3. How

- **Settings:** `chat.settings.contentEditing` and `chat.settings.selfEditing`, both absent = off (`chatSettingsSchema`).
- **`server/utils/chat/contentTools.ts`:** `contentTools(db, { user, protectedIds })`, offered when the switch is on, the model takes tools and the sender owns the chat. `protectedIds` are the Characters in this chat unless `selfEditing` is on.
  - `list_characters`: own Characters, then instance ones marked read-only: id, name, tags, each text's length, lorebook names and note counts.
  - `read_character({ id })`: every field, 20,000 characters of a long text at a time as `read_file` does, and its lorebook notes' names, keywords and lengths.
  - `read_lorebook_note({ characterId, noteId })`: one note's text. Lorebooks are never offered to the file tools, so this is the only way to read one.
  - `propose_character({ id?, fields?, edits?, notes? })`: without `id`, a new Character (`name` required). `fields` replace whole fields (`characterFieldsSchema` without `libraryIds`). `edits` are `{ field, find, replace }` on a text field, so a small change to a long text does not mean rewriting it. `notes` are `{ id?, name, keywords, content, alwaysSent? }`: with `id`, a change to that note.
  - `propose_character` is a dry run: it resolves the edits against the Character as it is (`find` must be there exactly once), validates the result, checks ownership and `protectedIds`, and writes nothing. Problems go back to the model as `{ error }`, as the file tools do.
- **Apply:** `POST /api/v1/chats/:id/messages/:messageId/proposals/:toolCallId`, the chat's owner only. It reads the proposal from the saved answer, resolves the edits again against the Character as it is now, and writes the Character and its notes in one transaction. Then it marks the part (`output.applied = { characterId, at }`). An edit whose `find` is gone answers 409: "The Character changed since this was proposed. Ask again."
- **Notes:** written to the Character's first lorebook the member may edit (`editFiles`). Without one, a library "<name> lorebook" with its lorebook switch on is made and attached, as card import does (`import.post.ts`). Keywords are the note's tags; `alwaysSent` is the lorebook option `constant`.
- **Chat route:** the tools join `tools`; saved reads lose their text beside `withoutPageText`; `context.ts` adds the instructions while the switch is on.
- **Client:** `PromptMenu.vue` (two items); `MessageContent.vue` (the read line); a new `ChatCharacterProposal.vue` (the card). An edit shows as its "find" and "replace" texts, a replaced field as the new text with the current one behind "Current", so no diff library. After Apply the Characters query is refetched.

## 4. Phases

| Phase | Builds | Done when |
| --- | --- | --- |
| 21.1 | Both switches, the three read tools, `propose_character` for a Character's fields, the card, the apply route, later-turn lines, instructions | Spike first: each platform's default model, asked for a full Character, sends a `propose_character` input that validates; if it often does not, flatten the input and say so. Tests: edits resolved (once, absent, twice), a refused field, someone else's and an instance Character refused, a Character in this chat refused without the second switch and accepted with it, later-turn lines, a saved read without text. In Chromium on both platforms: "make me a Character" gives a card; "Create" makes it and the card says "Created"; "change her greeting" proposes an edit; "Apply" changes it; a reload keeps both states; an edit made stale by hand answers the 409 message; an editor's message in a shared chat gets no tools |
| 21.2 | Lorebook notes: `read_lorebook_note`, `notes` in proposals, the lorebook made when missing | Tests: a note proposal validates; a note in a library the member cannot edit is refused. In Chromium: a new Character with three notes makes the Character, a lorebook and the notes on one press; a chat with that Character gets a note by its keyword; a changed note applies |
| 21.3 | Smoke step and live run | `scripts/app-smoke.ts`: "content editing" per platform proposes a named Character with one note, applies it, proposes a changed greeting, applies it, checks both, then deletes the Character and its lorebook; live run on both platforms; `README.md` says what the switch does |

Built (21.1):
- Spike (a throwaway route, deleted): each platform's default model (`deepseek/deepseek-v4.1-flash-1017` on OpenRouter, `deepseek-flash` on DeepSeek) was asked twice for a new Character and twice to change a Character it read. All 8 ended in a proposal that validates. Once, OpenRouter's first call sent empty fields, got the "needs a name" error, and sent a full one. Every change used `edits` (a greeting and a sentence of the instructions), none rewrote a field. The input was not flattened.
- `shared/utils/characterProposal.ts`: `characterProposalSchema` (plain types the model reads), `resolveProposal` (fields over the Character, then the edits, each `find` exactly once, `$` patterns in `replace` kept as written, checked with `characterFieldsSchema`; `stale` when an edit no longer fits), `PROPOSED_FIELD_LABELS`. `server/utils/chat/contentTools.ts`: `contentTools` (`list_characters`, `read_character` with `field` and `offset` past 20,000 characters, `propose_character` as a dry run), `withoutCharacterText`, `applyProposal` (one transaction, the message row locked: the Character written, the part marked `applied`). `POST /api/v1/chats/:id/messages/:messageId/proposals/:toolCallId` (the owner). Chat route: `contentEditing` = the switch, a model that takes tools, the owner sending; `protectedIds` = every lane's Character and the user Character unless `selfEditing`. `chatSettingsSchema`: `contentEditing`, `selfEditing`. Client: both switches in the "+" menu (the second only while the first is on), the read lines, `ChatToolCharacterProposal`, `characterProposalsKey` provided by `ChatView`.
- Changed from section 2: later turns keep a proposal's call as it was (input, and the output with `applied` once pressed), not one line. A model asked to change its unapplied draft needs the draft; a read still keeps only the id and name.
- Tests (`test/contentTools.test.ts`): edits once, missing and twice (in a text and across greetings), `$&` kept, a new Character without a name and a name too long; the list's read-only marks; someone else's, an instance and a chat's Character refused, the chat's accepted with self-editing; Create writes and marks, twice is 409, a stale edit is 409 with its message, a missing proposal 404; a saved read without its text. 234 tests pass.

Check in Chromium (admin, dev server on Node): on DeepSeek, two lanes asked for a retired space pirate each proposed a full Character (card with every field). "Create" made it and showed "Created" and "Open the Character". Asked to change her first greeting, both read her and proposed an edit of the greeting (struck-through old text, new text). "Apply" changed the first greeting only; the other lane's edit, now stale, answered "The Character changed since this was proposed. Ask again." After a reload both cards kept "Created"/"Applied" and the unapplied ones their buttons. With the chat shared, an editor's message ("call list_characters") got no tools and answered "no tool", with the owner's tool calls in its thread. On OpenRouter, a new chat listed the Character; with her as the chat's user Character both lanes got "…is in this chat: it can be read, not changed…" and told the member to turn on the second switch; with it on, both proposed the closing note, "Current" showed her current note, and "Apply" set it. With "Content editing" off, a follow-up answered from the thread without tools. The platform was put back to DeepSeek, both chats, the Character and the throwaway member deleted.

Built (21.2):
- `characterProposalSchema` gets `notes` (`id` to change one, `name`, `keywords`, `content`, `alwaysSent`), checked with `proposedNoteSchema` (the library's name, tag and text rules; a note needs keywords or "always sent"). `fields` is strict, so a key that is not a field fails the call. `ProposalOutput.lorebook` says where the notes go.
- `contentTools`: `lorebooksOf` (the Character's libraries with the lorebook switch on that the member reads, and whether they may change them, through `libraryAbilities`); `planNotes` (a changed note must be in a lorebook the member may change, names unique in their folder, new notes to the first lorebook the member may change or to a new one); `read_character` lists the lorebooks and their notes (id, name, keywords, length, "always sent"); `read_lorebook_note` reads one, 20,000 characters at a time, and keeps only its name once saved. `applyProposal` makes the lorebook when needed ("<name> lorebook", switch on, attached after the Character's libraries), adds and changes the notes in the same transaction (a changed note keeps its other lorebook options), and refuses with 409 when a note it changes is gone or a name is taken. The tools take the member (`user`), not their id.
- The model: the instructions say what notes are for and to send a Character's fields, edits and notes in one call; the tool's description says each call is a separate proposal. The chat route allows 8 steps while "Content editing" is on (5 otherwise): changing a note took list, read, read the note and propose, and the answer had no room left for its text. `repairToolCall` (route-wide): DeepSeek wrote long proposals with a `}` too many (the AI SDK refused them as not JSON, twice in one answer) and put the notes inside `fields` (dropped without a word by the non-strict object, so 3 of 4 answers proposed the Character first and the notes in a second call); both are put right before the input is checked.
- Client: the card lists the notes ("New" or "Changed", "Always sent", keywords, text) under "Lorebook notes, in …"; the read line names a note; after Apply the libraries query is refetched too.
- Tests: the repair (both slips, and other input left alone); notes listed and read; a note in a library the member can only read refused; a taken name, a note without keywords and a name with "/" refused; a new Character's notes to a new lorebook; Apply making the Character, the lorebook (switch on, attached) and the notes; a changed note keeping its other options. 237 tests pass.

Check in Chromium (admin, dev server on Node): on DeepSeek, before the repair, asked for Odette with three notes, one answer had two calls refused as not JSON and both answers proposed the Character first and the notes in a second call. "Create" on a proposal with notes made Odette, the library "Odette lorebook" (switch on, read by her) and its three notes. In a new chat with her on one lane, "Tell me about the wreck of the Marigold" sent that lane the note "The Marigold" (its trace) and she answered from it; the lane without her got no note. Asked to change the Marigold note, both answers read her and the note and proposed the changed note; "Apply" changed its text and keywords. On OpenRouter, both answers proposed Bram with two notes in one call; "Create" made him, "Bram lorebook" and its notes. After the repair and the instructions, four DeepSeek answers (two prompts) each sent one proposal with all three notes and no refused call. Whether the repair or the instructions did it is not visible: repaired calls leave no trace. The platform was put back to DeepSeek, the chats, Characters and lorebooks deleted.

Built (21.3):
- `scripts/app-smoke.ts`: a "content editing" step per platform, in a chat of its own with the switch on. The model is asked to propose a Character with a name only this run uses, the greeting "The lamp is lit." and one note "Harbour" (keyword "harbour"). The step presses Create on the answer's last accepted proposal and checks the Character, its lorebook (switch on) and the note. It then asks for the first greeting "The fog is in.", presses Apply, and checks the greeting changed and the instructions did not. Then it deletes the chat, the Character and its lorebook. `README.md`: a "Content editing" section (what the switch does, who applies, the second switch, editors), and the step in the smoke paragraph.

Live run (`scripts/app-smoke.ts`, no second member, 2026-11-30): all steps passed on both platforms. "content editing" created the Character with its note and applied the new greeting on OpenRouter (`deepseek/deepseek-v4.1-flash-1017`) and on DeepSeek (`deepseek-flash`), each with `propose_character`, `read_character`, `propose_character`. Without SECOND_SESSION the second-member steps were skipped. Images and read-aloud were also skipped (no image model, no speech on that platform). $0.0039 recorded on OpenRouter and $0.0047 on DeepSeek. The platform went back to DeepSeek, and no Character or library was left.

## 5. Ceilings

- No deleting, avatars or attaching libraries by the model.
- A note's text is replaced whole. Of the lorebook options, only keywords and "always sent". A changed note's card shows the new text only, not the current one.
- New notes go to the top level of the Character's first lorebook the member may change. A Character that already reads 5 libraries and has none gets no new lorebook: the model is told so.
- The tool-call repair knows two DeepSeek slips (a `}` too many at the end, notes inside `fields`); other malformed calls go back to the model as errors.
- A proposal is not refreshed when its Character changes: a stale edit is refused at Apply, and a whole-field replacement overwrites what is there (the card shows the current text).
- Two proposals for one Character in one answer are applied in the order pressed; the second may be stale.
- The proposed text stays in the answer, so whoever can read the chat reads it.
- Instance Characters cannot be changed this way.
- Plugins are not part of this. They are deferred with no design.
