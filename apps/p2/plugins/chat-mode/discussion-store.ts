// The Durable document holding every discussion and requirement draft for one conversation.
import { defineDoc } from "@earendil-works/pi-durable";
import { type DiscussionStoreState, emptyStore } from "./discussion-contract.ts";

export const DiscussionsDoc = defineDoc<DiscussionStoreState>({
	kind: "p2.discussions-store",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: emptyStore,
	checkpointWhen: () => true,
});
