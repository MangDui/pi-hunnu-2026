// Named team discussions, retained assistant memory, explicit references, and editable requirement drafts.
import { arr, bool, int, obj, opt, str, union, unknown, unsafe } from "@earendil-works/pi-schema";
import { literal, method, param, remote, sessionHost } from "@p2/app/v1";

export const SELECTION_LIMIT = 50;
export const POST_LIMIT = 4000;
export const REFERENCE_LIMIT = 20_000;

export type ReferenceKind = "file" | "dev-reply" | "diff" | "test-result";
export type DiscussionReference = {
	id: string;
	kind: ReferenceKind;
	label: string;
	text: string;
	path?: string;
	createdBy: { id: string; name: string };
	createdAt: number;
};

export type DiscussionPost = {
	id: string;
	seq: number;
	author: { id: string; name: string };
	text: string;
	at: number;
	kind: "person" | "question" | "answer";
	selected?: string[];
	referenceIds?: string[];
	replyTo?: { id: string; authorName: string; excerpt: string };
	model?: { provider: string; modelId: string };
	memoryId?: string;
};

export type DiscussionMemory = {
	id: string;
	questionId: string;
	answerId: string;
	question: string;
	answer: string;
	at: number;
};

export type DiscussionModelKind = "follow" | "selected" | "service";
export type StoredDiscussion = {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	modelKind: DiscussionModelKind;
	modelProvider?: string;
	modelModelId?: string;
	modelThinkingLevel?: string;
	messages: DiscussionPost[];
	memory: DiscussionMemory[];
	references: DiscussionReference[];
	projectRead: boolean;
	memoryRevision?: number;
};

export type RequirementSource = {
	messageId: string;
	author: string;
	kind: DiscussionPost["kind"];
	text: string;
	entry?: string;
};

export type RequirementDraft = {
	id: string;
	discussionId: string;
	title: string;
	status: "draft" | "confirmed";
	version: number;
	author: string;
	createdAt: number;
	updatedAt: number;
	confirmedAt?: number;
	confirmedBy?: string;
	goals: string[];
	confirmedRequirements: string[];
	constraints: string[];
	openQuestions: string[];
	acceptance: string[];
	sources: RequirementSource[];
	history: { fields?: RequirementFields; version: number; at: number; author: string; summary: string }[];
};

export type DiscussionStoreState = {
	nextSeq: number;
	activeId?: string;
	discussions: StoredDiscussion[];
	requirements: RequirementDraft[];
};

export type DiscussionView = DiscussionStoreState & {
	readonly ownId: string;
	readonly activeDiscussionId?: string;
};

export type ReferenceInput =
	| { kind: "file"; path: string }
	| { kind: "dev-reply" | "diff" | "test-result"; label: string; text: string };

const id = str({ minLength: 1, maxLength: 120 });
const text = str({ minLength: 1, maxLength: POST_LIMIT });
const strings = arr(str({ maxLength: 4000 }), { maxItems: 80 });
const ModelKindSchema = union([literal("follow"), literal("selected"), literal("service")]);
const ReferenceInputSchema = union([
	obj({ kind: literal("file"), path: str({ minLength: 1, maxLength: 1000 }) }),
	obj({
		kind: union([literal("dev-reply"), literal("diff"), literal("test-result")]),
		label: str({ minLength: 1, maxLength: 300 }),
		text: str({ minLength: 1, maxLength: REFERENCE_LIMIT }),
	}),
]);

const state = { snapshot: unsafe<DiscussionView>(unknown()), modelErrors: arr(str()) };
const participantMethods = {
	createDiscussion: method(obj({ id, name: str({ minLength: 1, maxLength: 80 }) })),
	renameDiscussion: method(obj({ id, name: str({ minLength: 1, maxLength: 80 }) })),
	selectDiscussion: method(obj({ id })),
	post: method(obj({ discussionId: id, messageId: id, text, replyToId: opt(id) })),
	ask: method(
		obj({
			discussionId: id,
			questionId: id,
			text,
			selected: opt(arr(id, { maxItems: SELECTION_LIMIT })),
			referenceIds: opt(arr(id, { maxItems: 50 })),
			useMemory: opt(bool()),
		}),
	),
	addReference: method(obj({ discussionId: id, referenceId: id, input: ReferenceInputSchema })),
	removeReference: method(obj({ discussionId: id, referenceId: id })),
	removeMemory: method(obj({ discussionId: id, memoryId: id })),
	clearMemory: method(obj({ discussionId: id })),
	createRequirement: method(
		obj({
			discussionId: id,
			requirementId: id,
			messageIds: arr(id, { minItems: 1, maxItems: SELECTION_LIMIT }),
			title: opt(str({ maxLength: 160 })),
		}),
	),
	updateRequirement: method(
		obj({
			requirementId: id,
			version: int({ minimum: 1 }),
			title: str({ minLength: 1, maxLength: 160 }),
			goals: strings,
			confirmedRequirements: strings,
			constraints: strings,
			openQuestions: strings,
			acceptance: strings,
			summary: opt(str({ maxLength: 300 })),
		}),
	),
	confirmRequirement: method(obj({ requirementId: id, version: int({ minimum: 1 }) })),
};
const ownerMethods = {
	...participantMethods,
	setModel: method(
		obj({
			discussionId: id,
			kind: ModelKindSchema,
			provider: opt(str({ minLength: 1, maxLength: 200 })),
			modelId: opt(str({ minLength: 1, maxLength: 300 })),
			thinkingLevel: opt(str({ minLength: 1, maxLength: 40 })),
		}),
	),
	setProjectRead: method(obj({ discussionId: id, allowed: bool() })),
};

export const Discussions = remote("p2.discussions", {
	version: 1,
	params: { session: param.str(), conversation: param.int() },
	hostAddress: sessionHost,
	variants: {
		reader: { state, methods: {} },
		participant: { state, methods: participantMethods },
		owner: { state, methods: ownerMethods },
	},
});

export type RequirementFields = Pick<
	RequirementDraft,
	"title" | "goals" | "confirmedRequirements" | "constraints" | "openQuestions" | "acceptance"
>;

export const emptyStore = (): DiscussionStoreState => ({ nextSeq: 1, discussions: [], requirements: [] });
