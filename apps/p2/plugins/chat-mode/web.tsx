// Web Chat mode opens a team discussion beside the agent's task composer.

import { BACKGROUND_CONTEXT, contribute, defineFacet } from "@p2/app/v1";
import {
	closePanel,
	getNavigation,
	openPanel,
	Sheet,
	SidePanel,
	Slots,
	useCanWrite,
	useComposerState,
	useObject,
	useOptimisticCall,
	useReadable,
	useRoute,
	useSidePanelShown,
	useStatus,
} from "@p2/app/v1/web";
import { useState } from "react";
import { TranscriptEntries } from "../chat/contract.ts";
import { ChatMode, DEFAULT_AGENT_NAME, mentionToken } from "./contract.ts";
import { DiscussionPanel } from "./discussion-panel.tsx";
import { CHAT_ENTRY_DISPLAYS } from "./display.ts";
import { PlanPanel } from "./plan-panel.tsx";
import "./style.css";

const PANEL = "team-chat";

/** One word, as typed after `@` and spoken: letters, digits, `_` and `-`, starting with a letter (AgentNameSchema). */
const VALID_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/** What the chip shows: the mode and the agent's name; a guess changes either. */
type Shown = { readonly enabled: boolean; readonly name: string };

/**
 * The owner's sheet for the agent's name in this conversation. Saving closes it at once: the chip shows the new name
 * while the rename is in flight, and a refused rename puts the old one back with the error in the toast.
 */
function NameSheet({ name, onSave, onClose }: { name: string; onSave: (name: string) => void; onClose: () => void }) {
	const [draft, setDraft] = useState(name);
	const valid = VALID_NAME.test(draft.trim());
	const save = () => {
		const next = draft.trim();
		if (!VALID_NAME.test(next)) return;
		onSave(next);
		onClose();
	};
	return (
		<Sheet title="Agent name" onClose={onClose}>
			<form
				className="stack"
				onSubmit={(event) => {
					event.preventDefault();
					save();
				}}
			>
				<label className="field">
					<span className="label">Name in this conversation</span>
					<input
						className="input"
						value={draft}
						maxLength={32}
						autoCapitalize="words"
						autoCorrect="off"
						spellCheck={false}
						aria-invalid={!valid}
						onChange={(event) => setDraft(event.target.value)}
					/>
				</label>
				<p className="muted small">
					People mention it as {mentionToken(valid ? draft.trim() : name)}, and in voice mode its name anywhere in
					what they say counts. One word: letters, digits, - and _.
				</p>
				<div className="inline-form">
					<button type="submit" className="button" disabled={!valid || draft.trim() === name}>
						Save
					</button>
					{name !== DEFAULT_AGENT_NAME && (
						<button type="button" className="text-action" onClick={() => setDraft(DEFAULT_AGENT_NAME)}>
							Reset to {DEFAULT_AGENT_NAME}
						</button>
					)}
				</div>
			</form>
		</Sheet>
	);
}

/** Beside Steer in the composer: the owner's switch; for guests, a marker while chat mode is on. */
function ChatModeChip() {
	const route = useRoute();
	const { session } = route;
	const mode = useObject(ChatMode, session ? { session, conversation: route.conversation ?? 1 } : undefined);
	const live = useStatus(mode) === "live";
	const { fail } = useComposerState();
	// The switch and the name flip at the tap; the state that arrives with the answer replaces the guess.
	const [{ enabled, name }, guess, pending] = useOptimisticCall<Shown, Partial<Shown>>(
		{ enabled: useReadable(mode?.enabled) ?? false, name: useReadable(mode?.name) ?? DEFAULT_AGENT_NAME },
		(shown, change) => ({ ...shown, ...change }),
		fail,
	);
	const [renaming, setRenaming] = useState(false);
	if (!mode || !live) return null;
	if (mode.variant !== "owner") return enabled ? <OpenDiscussion /> : null;
	return (
		<>
			<button
				type="button"
				className={`chip toggle chat-mode ${enabled ? "on" : ""}`}
				aria-pressed={enabled}
				disabled={pending}
				title="开启或关闭组员聊天"
				onClick={() =>
					guess({ enabled: !enabled }, async () => {
						await mode.set({ enabled: !enabled }, BACKGROUND_CONTEXT);
						const current = getNavigation().route;
						if (current.session !== session || current.conversation !== route.conversation) return;
						if (!enabled) openPanel(PANEL);
						else if (current.panel === PANEL) closePanel();
					})
				}
			>
				Chat
			</button>
			<button
				type="button"
				className="chip"
				onClick={() => (route.panel === "plan" ? closePanel() : openPanel("plan"))}
			>
				Plan
			</button>
			{enabled && (
				<>
					<OpenDiscussion />
					<button
						type="button"
						className="chip chat-mode-name"
						title={`Mentioned as ${mentionToken(name)}: rename`}
						aria-label={`Agent name ${name}. Rename`}
						onClick={() => setRenaming(true)}
					>
						{mentionToken(name)}
					</button>
				</>
			)}
			{renaming && (
				<NameSheet
					name={name}
					onSave={(next) => guess({ name: next }, () => mode.rename({ name: next }, BACKGROUND_CONTEXT))}
					onClose={() => setRenaming(false)}
				/>
			)}
		</>
	);
}

function OpenDiscussion() {
	const open = useRoute().panel === PANEL;
	return (
		<button
			type="button"
			className="chip on"
			aria-pressed={open}
			onClick={() => (open ? closePanel() : openPanel(PANEL))}
		>
			组员聊天
		</button>
	);
}

function ReadOnlyDiscussionButton() {
	const { session, conversation } = useRoute();
	const canWrite = useCanWrite(session);
	const mode = useObject(ChatMode, session && !canWrite ? { session, conversation } : undefined);
	const enabled = useReadable(mode?.enabled);
	return enabled ? <OpenDiscussion /> : null;
}

function DiscussionContent() {
	const { session, conversation, panel } = useRoute();
	const shown = useSidePanelShown();
	const open = Boolean(session && shown && panel === PANEL);
	const mode = useObject(ChatMode, session && open ? { session, conversation } : undefined);
	const enabled = useReadable(mode?.enabled);
	const name = useReadable(mode?.name) ?? DEFAULT_AGENT_NAME;
	if (session && shown && panel === "plan")
		return (
			<SidePanel title="计划" className="team-chat" testId="plan-panel" onClose={closePanel}>
				<div className="team-chat-scroll">
					<PlanPanel
						key={`${session}:${conversation}`}
						session={session}
						conversation={conversation}
						canEdit
						requirements={[]}
					/>
				</div>
			</SidePanel>
		);
	return session && open && enabled ? (
		<DiscussionPanel key={`${session}:${conversation}`} session={session} conversation={conversation} name={name} />
	) : null;
}

export default defineFacet((host) => {
	contribute(host, "p2.chat-mode-web", (self) => {
		self.contribute(Slots, {
			"composer:chat-mode": ChatModeChip,
			"chat-panel:team-chat": DiscussionContent,
			"topbar-start:team-chat": ReadOnlyDiscussionButton,
		});
		self.contribute(TranscriptEntries, CHAT_ENTRY_DISPLAYS);
	});
});
