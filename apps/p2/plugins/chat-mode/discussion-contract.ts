// The team's discussion and its explicitly requested, tool-free Pi answers.
import { arr, bool, int, nul, obj, opt, type Static, str, union } from "@earendil-works/pi-schema";
import { literal, method, param, propertiesOf, remote, sessionHost } from "@p2/app/v1";

export const DISCUSSION_ENTRY = "team-chat.post";
export const SELECTION_LIMIT = 20;
export const POST_LIMIT = 4000;

const MessageRef = obj({ entry: int({ minimum: 1 }), index: int({ minimum: 0, maximum: 1 }) });
export const PostSchema = obj({
	author: obj({ id: str(), name: str() }),
	text: str(),
	at: int(),
	kind: union([literal("person"), literal("question"), literal("answer")]),
	quote: opt(obj({ ...propertiesOf(MessageRef), name: str(), excerpt: str() })),
});
export const PostsSchema = arr(PostSchema);
const MessageSchema = obj({ ...propertiesOf(PostSchema), entry: int(), index: int() });
export type DiscussionMessage = Static<typeof MessageSchema>;
const PageSchema = obj({ messages: arr(MessageSchema), more: bool() });

const text = str({ minLength: 1, maxLength: POST_LIMIT });
const requestId = str({ minLength: 1, maxLength: 100 });
const page = method(obj({ before: int({ minimum: 1 }) }), PageSchema);
const state = { latest: union([PageSchema, nul()]), ownId: str() };
export const Discussion = remote("p2.team-chat", {
	version: 1,
	params: { session: param.str(), conversation: param.int() },
	hostAddress: sessionHost,
	variants: {
		reader: { state, methods: { page } },
		participant: {
			state,
			methods: {
				page,
				post: method(obj({ text, requestId, replyTo: opt(MessageRef) })),
				ask: method(
					obj({
						text,
						requestId,
						selected: arr(MessageRef, {
							minItems: 1,
							maxItems: SELECTION_LIMIT,
						}),
					}),
				),
			},
		},
	},
});
