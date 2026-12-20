// Confirmation and receipt for deleting checkpoints earlier than a reply.
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { closeLayers, errorText, openLayer, Sheet, useObject, useRoute, useSheet } from "@p2/app/v1/web";
import { useEffect, useState } from "react";
import { TurnChanges } from "./contract.ts";

const NAME = "prune-checkpoints";

export function openPruneSheet(conversation: number, entry: number) {
	openLayer({ kind: "sheet", name: NAME, locator: `${conversation}:${entry}` });
}

export function PruneSheetLayer() {
	const route = useRoute();
	const layer = useSheet(NAME);
	const locator = layer?.locator?.match(/^(\d+):(\d+)$/);
	const entry = Number(locator?.[2]);
	if (!route.session || Number(locator?.[1]) !== route.conversation || !Number.isSafeInteger(entry) || entry < 1)
		return null;
	return (
		<PruneSheet
			key={`${route.session}:${layer?.locator}`}
			session={route.session}
			conversation={route.conversation}
			entry={entry}
		/>
	);
}

type State =
	| { kind: "loading" }
	| { kind: "preview"; expected: string[] }
	| { kind: "pruning" }
	| { kind: "done"; count: number; bytes: number }
	| { kind: "error"; message: string };

function PruneSheet({ session, conversation, entry }: { session: string; conversation: number; entry: number }) {
	const server = useObject(TurnChanges, { session, conversation }, { variant: "owner" });
	const [state, setState] = useState<State>({ kind: "loading" });
	useEffect(() => {
		if (!server) return;
		let current = true;
		server.previewPrune({ entry }, BACKGROUND_CONTEXT).then(
			(expected) => {
				if (current) setState({ kind: "preview", expected });
			},
			(error) => {
				if (current) setState({ kind: "error", message: errorText(error) });
			},
		);
		return () => {
			current = false;
		};
	}, [server, entry]);
	const confirm = async (expected: string[]) => {
		if (!server || !expected.length) return;
		setState({ kind: "pruning" });
		try {
			const result = await server.prune({ entry, expected }, BACKGROUND_CONTEXT);
			setState({ kind: "done", ...result });
		} catch (error) {
			setState({ kind: "error", message: errorText(error) });
		}
	};
	const canConfirm = state.kind === "preview" && state.expected.length > 0;
	const busy = state.kind === "pruning";
	return (
		<Sheet
			title="清除更早的恢复点"
			className="tr-prune-sheet"
			testId="prune-checkpoints"
			onClose={() => {
				if (!busy) closeLayers();
			}}
		>
			<div className="stack">
				{state.kind === "loading" && <output>正在查看可清除的恢复点…</output>}
				{state.kind === "pruning" && <output>正在清除恢复点…</output>}
				{state.kind === "preview" &&
					(state.expected.length ? (
						<>
							<p>将永久清除这条回复之前的 {state.expected.length} 个恢复点。</p>
							<p className="muted">这条回复及之后的恢复点、聊天记录和当前文件都会保留。</p>
						</>
					) : (
						<p className="empty-note">没有可清除的更早恢复点。</p>
					))}
				{state.kind === "done" && (
					<output>
						已清除 {state.count} 个恢复点，释放 {state.bytes.toLocaleString()} 字节。
					</output>
				)}
				{state.kind === "error" && <p role="alert">{state.message}</p>}
				<div className="inline-form">
					<button type="button" className="button" disabled={busy} onClick={closeLayers}>
						{canConfirm ? "取消" : "关闭"}
					</button>
					{state.kind === "preview" && state.expected.length > 0 && (
						<button
							type="button"
							className="button danger"
							data-testid="confirm-prune"
							onClick={() => void confirm(state.expected)}
						>
							确认清除
						</button>
					)}
				</div>
			</div>
		</Sheet>
	);
}
