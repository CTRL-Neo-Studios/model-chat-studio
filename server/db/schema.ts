import {
	type AnyPgColumn,
	bigint,
	boolean,
	customType,
	index,
	integer,
	jsonb,
	numeric,
	pgTable,
	primaryKey,
	text,
	timestamp,
	unique,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";
import {relations, sql} from "drizzle-orm";
import type {UIMessage} from "ai";
import {type ChatSettings, type ContextBlock, LANE_COLORS, type MessageMetadata, type ModelParams} from "../../shared/utils/chat";
import type {Lore, Lorebook} from "../../shared/utils/lorebook";
import type {UserPreferences} from "../../shared/utils/preferences";
import type {ProfileBlock} from "../../shared/utils/structureProfile";
import type {FolderDefaults} from "../../shared/utils/folderDefaults";
import type {Package, PackageCopies, PackageItems, PackageSource, PackageTexts} from "../../shared/utils/package";
import {SEARCH_PROVIDERS} from "../../shared/utils/search";

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' })

const createdAt = timestamp({ withTimezone: true }).defaultNow().notNull()

const createdUpdatedAtColumns = {
	createdAt,
	updatedAt: timestamp({ withTimezone: true })
		.defaultNow()
		.$onUpdate(() => new Date())
		.notNull(),
}

/** USD amounts. Returned as numbers, not strings. */
const usd = () => numeric({ precision: 16, scale: 8, mode: 'number' })

export const inferencePlatforms = ["openrouter", "deepseek"] as const

// Tables

export const user = pgTable("user", {
	id: uuid().primaryKey().defaultRandom(),
	githubId: bigint({ mode: 'number' }).notNull().unique(),
	username: text().notNull(),
	name: text(),
	email: text(),
	avatarUrl: text(),
	role: text({ enum: ["user", "moderator", "admin"] })
		.default("user")
		.notNull(),
	banned: boolean().notNull().default(false),
	banReason: text(),
	banExpires: timestamp({ withTimezone: true }),
	/** `null` falls back to the instance default. */
	monthlyBudgetUsd: usd(),
	/** Read through `userPreferencesSchema`, which fills in defaults. */
	preferences: jsonb().$type<Partial<UserPreferences>>().notNull().default({}),

	...createdUpdatedAtColumns
});

export const invite = pgTable("invite", {
	id: uuid().primaryKey().defaultRandom(),
	codeHash: text().notNull().unique(),
	createdBy: uuid().references(() => user.id, { onDelete: "set null" }),
	maxUses: integer().notNull().default(1),
	useCount: integer().notNull().default(0),
	expiresAt: timestamp({ withTimezone: true }),
	revokedAt: timestamp({ withTimezone: true }),
	createdAt,
});

export const setting = pgTable("setting", {
	key: text().primaryKey(),
	value: jsonb().notNull(),
	updatedAt: timestamp({ withTimezone: true })
		.defaultNow()
		.$onUpdate(() => new Date())
		.notNull(),
});

export const modelSetting = pgTable("modelSetting", {
	platform: text({ enum: inferencePlatforms }).notNull(),
	modelId: text().notNull(),
	/** Allowlist membership. Off by default, so a row that only overrides prices allowlists nothing. */
	enabled: boolean().notNull().default(false),
	/** USD per 1M tokens; `null` means no override. */
	priceInput: usd(),
	priceCachedInput: usd(),
	priceOutput: usd(),
}, (t) => [
	primaryKey({ columns: [t.platform, t.modelId] }),
]);

export const userApiKey = pgTable("userApiKey", {
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	/** A model platform, or a web search provider (`SEARCH_PROVIDERS`). */
	platform: text({ enum: [...inferencePlatforms, ...SEARCH_PROVIDERS] }).notNull(),
	/** First byte of the decoded value is the encryption key version. */
	ciphertext: text().notNull(),

	...createdUpdatedAtColumns
}, (t) => [
	primaryKey({ columns: [t.userId, t.platform] }),
]);

/** A member's folder of chats. Folders nest; their order is by name, so there is no position. */
export const chatFolder = pgTable("chatFolder", {
	id: uuid().primaryKey().defaultRandom(),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	/** `null` is the top level. Deleting a folder moves its content up first; `set null` is a backstop. */
	parentId: uuid().references((): AnyPgColumn => chatFolder.id, { onDelete: "set null" }),
	name: text().notNull(),
	/** What a new chat started in it (or in a folder inside it without its own) begins with; `null`: none. */
	defaults: jsonb().$type<FolderDefaults>(),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.userId),
]);

export const chat = pgTable("chat", {
	id: uuid().primaryKey().defaultRandom(),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	title: text(),
	/** Link access: `public` means anyone with the link can read. */
	visibility: text({ enum: ["private", "public"] }).notNull().default("private"),
	/** Settings shared by every lane; each lane's model settings live in `chatModel`. */
	settings: jsonb().$type<ChatSettings>().notNull().default({}),
	/** `null` is no folder. */
	folderId: uuid().references(() => chatFolder.id, { onDelete: "set null" }),
	/** Hidden from the chat list and deleted when its page is left; swept after 24 h. "Keep this chat" clears it. */
	temporary: boolean().notNull().default(false),
	/** The chat's structure profile: blocks sent around its thread. `null` sends the thread as it is. */
	structureProfileId: uuid().references((): AnyPgColumn => structureProfile.id, { onDelete: "set null" }),
	/** Who the user is in this chat: its name stands for `{{user}}`, its instructions tell the models about them. */
	userCharacterId: uuid().references((): AnyPgColumn => character.id, { onDelete: "set null" }),
	/** `separate`: each lane answers alone and sees only its own answers. `group`: one shared thread, lanes answer in turn. Set at creation. */
	mode: text({ enum: ["separate", "group"] }).notNull().default("separate"),
	/** The tip of the branch shown: its last user message. `null` reads as the newest user message. */
	leafId: text().references((): AnyPgColumn => message.id, { onDelete: "set null" }),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.userId, t.createdAt),
]);

/** A model with its settings, used to start lanes. `ownerId` `null` is an instance profile, published by an admin. */
export const modelProfile = pgTable("modelProfile", {
	id: uuid().primaryKey().defaultRandom(),
	ownerId: uuid().references(() => user.id, { onDelete: "cascade" }),
	name: text().notNull(),
	color: text({ enum: LANE_COLORS }),
	/** The platform `modelId` belongs to: the active one when the model was chosen. */
	platform: text({ enum: inferencePlatforms }).notNull(),
	modelId: text().notNull(),
	/** `null` uses the default instructions. */
	systemPrompt: text(),
	params: jsonb().$type<ModelParams>().notNull().default({}),
	/** The Character lanes started from this profile begin with. */
	characterId: uuid().references((): AnyPgColumn => character.id, { onDelete: "set null" }),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.ownerId),
]);

/** A lane: one model answering in a chat, with its own settings and its own thread of answers. */
export const chatModel = pgTable("chatModel", {
	id: uuid().primaryKey().defaultRandom(),
	chatId: uuid().notNull().references(() => chat.id, { onDelete: "cascade" }),
	/** The profile the lane was started from; changing the lane does not change the profile. */
	profileId: uuid().references(() => modelProfile.id, { onDelete: "set null" }),
	position: integer().notNull(),
	enabled: boolean().notNull().default(true),
	/** `null` shows the model's name. */
	name: text(),
	color: text({ enum: LANE_COLORS }),
	/** The platform `modelId` belongs to; set together with it. */
	platform: text({ enum: inferencePlatforms }),
	/** `null` is the active platform's default model. */
	modelId: text(),
	systemPrompt: text(),
	params: jsonb().$type<ModelParams>().notNull().default({}),
	/** Who the lane is; its instructions replace `systemPrompt` while it is set. Edits to the Character apply at once. */
	characterId: uuid().references((): AnyPgColumn => character.id, { onDelete: "set null" }),
	createdAt,
}, (t) => [
	index().on(t.chatId, t.position),
]);

export const chatShare = pgTable("chatShare", {
	chatId: uuid().notNull().references(() => chat.id, { onDelete: "cascade" }),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	/** `viewer` reads the chat; `editor` also takes part: sends, edits, votes, switches (milestone 11). */
	role: text({ enum: ["viewer", "editor"] }).notNull().default("viewer"),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.chatId, t.userId] }),
	index().on(t.userId),
]);

export const message = pgTable("message", {
	id: text().primaryKey(),
	/** Insertion order. `createdAt` is not precise enough to order messages. */
	seq: integer().generatedAlwaysAsIdentity(),
	chatId: uuid().notNull().references(() => chat.id, { onDelete: "cascade" }),
	/**
	 * An answer's user message. A user message's or summary's: the user message before it on its branch (none for the
	 * first); user messages with the same parent are the branches at that point.
	 */
	parentId: text().references((): AnyPgColumn => message.id, { onDelete: "set null" }),
	role: text({ enum: ["user", "assistant", "system"] }).notNull(),
	parts: jsonb().$type<UIMessage['parts']>().notNull(),
	metadata: jsonb().$type<MessageMetadata>(),
	/** The lane that wrote an answer; `null` on user messages and on answers of a deleted lane. */
	chatModelId: uuid().references(() => chatModel.id, { onDelete: "set null" }),
	/** Who sent a user message: the owner or an editor; `null` on answers and summaries, and once the sender is gone. */
	userId: uuid().references(() => user.id, { onDelete: "set null" }),
	/** On answers, the version shown: a lane's other answers to the same message are its earlier versions. */
	active: boolean().notNull().default(true),
	createdAt,
}, (t) => [
	index().on(t.chatId, t.seq),
	uniqueIndex("message_active_answer").on(t.parentId, t.chatModelId).where(sql`${t.role} = 'assistant' and ${t.active}`),
]);

/** What one answer was given: its context blocks in the order sent. Messages and files are referenced, not copied. */
export const turnTrace = pgTable("turnTrace", {
	messageId: text().primaryKey().references(() => message.id, { onDelete: "cascade" }),
	blocks: jsonb().$type<ContextBlock[]>().notNull(),
	createdAt,
});

export const vote = pgTable("vote", {
	chatId: uuid().notNull().references(() => chat.id, { onDelete: "cascade" }),
	messageId: text().notNull().references(() => message.id, { onDelete: "cascade" }),
	isUpvoted: boolean().notNull(),
}, (t) => [
	primaryKey({ columns: [t.chatId, t.messageId] }),
]);

export const file = pgTable("file", {
	id: uuid().primaryKey().defaultRandom(),
	ownerId: uuid().references(() => user.id, { onDelete: "set null", onUpdate: "cascade" }),
	/** No foreign key: the home page uploads before the chat row exists. */
	chatId: uuid(),
	messageId: text().references(() => message.id, { onDelete: "set null" }),
	blobPath: text().notNull(),
	fileName: text(),
	mediaType: text().notNull(),
	size: integer().notNull(),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.chatId),
]);

/** A context library: files and notes a chat can read, shared with people in `libraryMember`. */
export const library = pgTable("library", {
	id: uuid().primaryKey().defaultRandom(),
	ownerId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	name: text().notNull(),
	description: text(),
	/** The lorebook switch and the book's options (milestone 9 plan, section 2b); `null` for an ordinary library. */
	lorebook: jsonb().$type<Lorebook>(),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.ownerId),
]);

export const libraryRoles = ["viewer", "editor"] as const

/** Someone a library is shared with: reads it and attaches it (`viewer`), also changes its files (`editor`). */
export const libraryMember = pgTable("libraryMember", {
	libraryId: uuid().notNull().references(() => library.id, { onDelete: "cascade" }),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	role: text({ enum: libraryRoles }).notNull(),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.libraryId, t.userId] }),
	index().on(t.userId),
]);

/** A library attached to a chat: every lane of the chat reads it. Attach order is `createdAt`. */
export const chatLibrary = pgTable("chatLibrary", {
	chatId: uuid().notNull().references(() => chat.id, { onDelete: "cascade" }),
	libraryId: uuid().notNull().references(() => library.id, { onDelete: "cascade" }),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.chatId, t.libraryId] }),
	index().on(t.libraryId),
]);

/** Blocks of conversation data sent around a chat's thread. `ownerId` `null` is an instance profile, published by an admin. */
export const structureProfile = pgTable("structureProfile", {
	id: uuid().primaryKey().defaultRandom(),
	ownerId: uuid().references(() => user.id, { onDelete: "cascade" }),
	name: text().notNull(),
	blocks: jsonb().$type<ProfileBlock[]>().notNull(),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.ownerId),
]);

/**
 * A Character: who a lane is in a chat (an Engineer, a Designer, a persona), or who the user is. Its instructions take
 * the place of the lane's system prompt. `ownerId` `null` is an instance Character, published by an admin.
 */
export const character = pgTable("character", {
	id: uuid().primaryKey().defaultRandom(),
	ownerId: uuid().references(() => user.id, { onDelete: "cascade" }),
	name: text().notNull(),
	color: text({ enum: LANE_COLORS }),
	instructions: text().notNull().default(""),
	/** An image `file` row without a chat; it goes with the Character. */
	avatarFileId: uuid().references((): AnyPgColumn => file.id, { onDelete: "set null" }),
	/** Opening answers of a chat with this Character, the first shown first (milestone 9). */
	greetings: jsonb().$type<string[]>().notNull().default([]),
	/** Example dialogue, sent after the instructions. */
	examples: text().notNull().default(""),
	/** The closing note, sent after the conversation on every turn (a card's `post_history_instructions`). */
	note: text().notNull().default(""),
	/** Shown on the Characters page; never sent to a model. */
	creatorNotes: text().notNull().default(""),
	tags: jsonb().$type<string[]>().notNull().default([]),
	/** An imported card's fields that have no place here, written back on export; `null` for Characters made here. */
	card: jsonb().$type<Record<string, unknown>>(),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.ownerId),
]);

/** A library a Character reads, in every chat it joins, for its own lane only. Attach order is `createdAt`. */
export const characterLibrary = pgTable("characterLibrary", {
	characterId: uuid().notNull().references(() => character.id, { onDelete: "cascade" }),
	libraryId: uuid().notNull().references(() => library.id, { onDelete: "cascade" }),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.characterId, t.libraryId] }),
	index().on(t.libraryId),
]);

/** One node of a library: a folder, an uploaded file or a Markdown note. */
export const libraryEntry = pgTable("libraryEntry", {
	id: uuid().primaryKey().defaultRandom(),
	libraryId: uuid().notNull().references(() => library.id, { onDelete: "cascade" }),
	/** `null` is the top level. Deleting a folder deletes everything in it. */
	parentId: uuid().references((): AnyPgColumn => libraryEntry.id, { onDelete: "cascade" }),
	kind: text({ enum: ["folder", "file", "note"] }).notNull(),
	name: text().notNull(),
	tags: text().array().notNull().default(sql`'{}'::text[]`),
	/** The upload, for a file. Its blob is deleted with the entry. */
	fileId: uuid().references(() => file.id, { onDelete: "cascade" }),
	/** Markdown, for a note. */
	content: text(),
	/** A note's lorebook options (section 2b); `null` when it has none. Kept when the library's switch is off. */
	lore: jsonb().$type<Lore>(),
	/**
	 * The name and text of a note or text file, with words split by the app (`Intl.Segmenter`, so Chinese words are
	 * separate) for full-text search. `null` until filled: search fills what is missing, and a change of name or text
	 * clears it.
	 */
	searchText: text(),
	searchVector: tsvector().generatedAlwaysAs(sql`to_tsvector('english', coalesce("searchText", ''))`),
	createdBy: uuid().references(() => user.id, { onDelete: "set null" }),

	...createdUpdatedAtColumns
}, (t) => [
	// Names are unique within a folder, the top level included.
	unique().on(t.libraryId, t.parentId, t.name).nullsNotDistinct(),
	index().on(t.fileId),
	index().using('gin', t.searchVector),
]);

/** A file uploaded to a platform (DeepSeek PDFs), cached per account key. */
export const providerFile = pgTable("providerFile", {
	fileId: uuid().notNull().references(() => file.id, { onDelete: "cascade" }),
	platform: text({ enum: inferencePlatforms }).notNull(),
	/** Hash of the API key it was uploaded with: remote ids belong to one account. */
	keyHash: text().notNull(),
	remoteId: text().notNull(),
	expiresAt: timestamp({ withTimezone: true }),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.fileId, t.platform, t.keyHash] }),
]);

/** Append-only spend ledger. Messages can be deleted by edits; spend cannot. */
export const usageEvent = pgTable("usageEvent", {
	id: uuid().primaryKey().defaultRandom(),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	chatId: uuid().references(() => chat.id, { onDelete: "set null" }),
	/** `search`: one web search; `model` is the search provider (milestone 19). */
	kind: text({ enum: ["chat", "title", "stt", "tts", "image", "parse", "compact", "decision", "search"] }).notNull(),
	platform: text({ enum: inferencePlatforms }).notNull(),
	model: text(),
	provider: text(),
	inputTokens: integer(),
	cachedInputTokens: integer(),
	outputTokens: integer(),
	reasoningTokens: integer(),
	/** `null` when the cost is unknown. */
	costUsd: usd(),
	/** Paid with the user's own key; does not count against the budget. */
	byok: boolean().notNull().default(false),
	createdAt,
}, (t) => [
	index().on(t.userId, t.createdAt),
]);

export const pinKinds = ["chat", "chatFolder", "modelProfile", "library", "structureProfile", "character"] as const

/**
 * What a member pinned to the top of a list. Per member, since instance profiles and shared libraries
 * are pinned by each person on their own. No foreign key to the pinned row: a pin left by a deletion is ignored.
 */
export const pin = pgTable("pin", {
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	kind: text({ enum: pinKinds }).notNull(),
	targetId: uuid().notNull(),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.userId, t.kind, t.targetId] }),
]);

export const listingKinds = ["character", "library", "structureProfile", "pack"] as const
export const listingStatuses = ["listed", "unlisted", "removed"] as const
export const versionStatuses = ["approved", "pending", "rejected"] as const

/** What a member published to Explore (milestone 13): its texts, and its content as versions of a package. */
export const listing = pgTable("listing", {
	id: uuid().primaryKey().defaultRandom(),
	ownerId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	kind: text({ enum: listingKinds }).notNull(),
	name: text().notNull(),
	summary: text().notNull().default(""),
	/** Markdown, shown with the answers' renderer. */
	description: text().notNull().default(""),
	tags: jsonb().$type<string[]>().notNull().default([]),
	/** One of the instance's categories, or none. */
	category: text(),
	/** `unlisted`: hidden by its publisher. `removed`: by an admin or moderator, with `statusReason`. */
	status: text({ enum: listingStatuses }).notNull().default("listed"),
	statusReason: text(),
	featured: boolean().notNull().default(false),
	currentVersionId: uuid().references((): AnyPgColumn => listingVersion.id, { onDelete: "set null" }),
	/** The listing this one was published from a copy of. */
	basedOnId: uuid().references((): AnyPgColumn => listing.id, { onDelete: "set null" }),
	/** The publisher's own items the latest version was taken from, for "Publish an update". Never shown to others. */
	source: jsonb().$type<PackageSource>().notNull(),
	/** Members who got it, counted at their first get. */
	gets: integer().notNull().default(0),
	/** Members who starred it, kept with each star and unstar. */
	stars: integer().notNull().default(0),
	publishedAt: timestamp({ withTimezone: true }).defaultNow().notNull(),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.ownerId),
	index().on(t.status, t.publishedAt),
]);

/** One snapshot of a listing's content: a package, numbered from 1, with a note on what changed. */
export const listingVersion = pgTable("listingVersion", {
	id: uuid().primaryKey().defaultRandom(),
	listingId: uuid().notNull().references(() => listing.id, { onDelete: "cascade" }),
	number: integer().notNull(),
	notes: text().notNull().default(""),
	content: jsonb().$type<Package>().notNull(),
	/** Bytes, the package's JSON with its files. */
	size: integer().notNull(),
	/** `approved` is on Explore (the newest approved is the listing's current version); `pending` waits for review. */
	status: text({ enum: versionStatuses }).notNull().default("approved"),
	/** A rejection's reason, for its publisher. */
	reason: text(),
	reviewedBy: uuid().references(() => user.id, { onDelete: "set null" }),
	reviewedAt: timestamp({ withTimezone: true }),
	createdAt,
}, (t) => [
	unique().on(t.listingId, t.number),
]);

/** The files a version owns, by the package's keys: copies of the publisher's, removed with the listing. */
export const listingFile = pgTable("listingFile", {
	versionId: uuid().notNull().references(() => listingVersion.id, { onDelete: "cascade" }),
	key: text().notNull(),
	fileId: uuid().notNull().references(() => file.id, { onDelete: "cascade" }),
}, (t) => [
	primaryKey({ columns: [t.versionId, t.key] }),
	index().on(t.fileId),
]);

/** What a member got from Explore, at which version, and the copies it made. */
export const acquisition = pgTable("acquisition", {
	id: uuid().primaryKey().defaultRandom(),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	listingId: uuid().notNull().references(() => listing.id, { onDelete: "cascade" }),
	versionId: uuid().references(() => listingVersion.id, { onDelete: "set null" }),
	created: jsonb().$type<PackageCopies>().notNull(),
	createdAt,
}, (t) => [
	index().on(t.userId, t.listingId),
]);

/**
 * A member's Content Package (milestone 17): their items and a chat setup, published as one listing. It points at
 * the items; publishing copies them as they are then. `texts` are the listing's while it is a draft; once published,
 * the listing holds them. Deleting the listing makes it a draft again.
 */
export const contentPackage = pgTable("contentPackage", {
	id: uuid().primaryKey().defaultRandom(),
	ownerId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	name: text().notNull(),
	items: jsonb().$type<PackageItems>().notNull().default({ characterIds: [], libraryIds: [], structureProfileIds: [] }),
	/** A folder's defaults, for the chat it starts; `null`: none. */
	setup: jsonb().$type<FolderDefaults>(),
	texts: jsonb().$type<PackageTexts>().notNull().default({ summary: "", description: "", tags: [], category: null }),
	listingId: uuid().unique().references(() => listing.id, { onDelete: "set null" }),

	...createdUpdatedAtColumns
}, (t) => [
	index().on(t.ownerId),
]);

/** A member's star on a listing (milestone 14): one per member and listing, counted in `listing.stars`. */
export const star = pgTable("star", {
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	listingId: uuid().notNull().references(() => listing.id, { onDelete: "cascade" }),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.userId, t.listingId] }),
	index().on(t.listingId),
]);

/** A member's named list of starred listings; only its owner sees it. */
export const starList = pgTable("starList", {
	id: uuid().primaryKey().defaultRandom(),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	name: text().notNull(),
	description: text().notNull().default(""),
	createdAt,
}, (t) => [
	index().on(t.userId),
]);

/** A listing in a star list, once per list. Being in a list means the listing is starred. */
export const starListItem = pgTable("starListItem", {
	listId: uuid().notNull().references(() => starList.id, { onDelete: "cascade" }),
	listingId: uuid().notNull().references(() => listing.id, { onDelete: "cascade" }),
	createdAt,
}, (t) => [
	primaryKey({ columns: [t.listId, t.listingId] }),
	index().on(t.listingId),
]);

export const reportStatuses = ["open", "dismissed", "acted"] as const

/** A member's report of a listing, for admins and moderators; one open report per member and listing. */
export const listingReport = pgTable("listingReport", {
	id: uuid().primaryKey().defaultRandom(),
	listingId: uuid().notNull().references(() => listing.id, { onDelete: "cascade" }),
	userId: uuid().notNull().references(() => user.id, { onDelete: "cascade" }),
	reason: text().notNull(),
	status: text({ enum: reportStatuses }).notNull().default("open"),
	resolvedBy: uuid().references(() => user.id, { onDelete: "set null" }),
	createdAt,
}, (t) => [
	index().on(t.status, t.createdAt),
	uniqueIndex("listingReport_open_once").on(t.listingId, t.userId).where(sql`${t.status} = 'open'`),
]);

// Relations

export const userRelations = relations(user, ({ many }) => ({
	chats: many(chat),
	files: many(file),
}))

export const chatRelations = relations(chat, ({ one, many }) => ({
	user: one(user, { fields: [chat.userId], references: [user.id] }),
	folder: one(chatFolder, { fields: [chat.folderId], references: [chatFolder.id] }),
	messages: many(message),
	models: many(chatModel),
	shares: many(chatShare),
	votes: many(vote),
}))

export const chatModelRelations = relations(chatModel, ({ one }) => ({
	chat: one(chat, { fields: [chatModel.chatId], references: [chat.id] }),
	profile: one(modelProfile, { fields: [chatModel.profileId], references: [modelProfile.id] }),
}))

export const modelProfileRelations = relations(modelProfile, ({ one }) => ({
	owner: one(user, { fields: [modelProfile.ownerId], references: [user.id] }),
}))

export const chatShareRelations = relations(chatShare, ({ one }) => ({
	chat: one(chat, { fields: [chatShare.chatId], references: [chat.id] }),
	user: one(user, { fields: [chatShare.userId], references: [user.id] }),
}))

export const messageRelations = relations(message, ({ one }) => ({
	chat: one(chat, { fields: [message.chatId], references: [chat.id] }),
}))

export const voteRelations = relations(vote, ({ one }) => ({
	chat: one(chat, { fields: [vote.chatId], references: [chat.id] }),
	message: one(message, { fields: [vote.messageId], references: [message.id] }),
}))

export const fileRelations = relations(file, ({ one, many }) => ({
	owner: one(user, { fields: [file.ownerId], references: [user.id] }),
	providerFiles: many(providerFile),
}))

export const providerFileRelations = relations(providerFile, ({ one }) => ({
	file: one(file, { fields: [providerFile.fileId], references: [file.id] }),
}))
