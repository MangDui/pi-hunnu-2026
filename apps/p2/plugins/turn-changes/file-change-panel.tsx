// The diff and single-file rollback for one saved reply.
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import {
	closePanel,
	errorText,
	LinesBlock,
	openPanel,
	patchLines,
	SidePanel,
	useObject,
	useReadable,
	useRoute,
	useSidePanelShown,
} from "@p2/app/v1/web";
import { useEffect, useMemo, useState } from "react";
import { TurnChanges } from "./contract.ts";

const PREFIX = "turn-file";

export function openFileChange(conversation: number, entry: number, fileId: string) {
	openPanel(`${PREFIX}:${conversation}:${entry}:${fileId}`);
}

export function FileChangePanelLayer() {
	const { session, conversation, panel } = useRoute();
	const shown = useSidePanelShown();
	if (!shown || !session || !panel?.startsWith(`${PREFIX}:`)) return null;
	const match = /^turn-file:(\d+):(\d+):([a-f0-9]{64})$/.exec(panel);
	if (!match || Number(match[1]) !== conversation) return null;
	const entry = Number(match[2]);
	if (!Number.isSafeInteger(entry) || entry < 1) return null;
	return (
		<FileChangePanel
			key={`${session}:${panel}`}
			session={session}
			conversation={conversation}
			entry={entry}
			fileId={match[3]}
		/>
	);
}

function FileChangePanel({
	session,
	conversation,
	entry,
	fileId,
}: {
	session: string;
	conversation: number;
	entry: number;
	fileId: string;
}) {
	const server = useObject(TurnChanges, { session, conversation }, { variant: "owner" });
	const pruned = useReadable(server?.pruned);
	type Api = NonNullable<typeof server>;
	type File = Awaited<ReturnType<Api["list"]>>["files"][number];
	type Plan = Awaited<ReturnType<Api["previewFileRollback"]>>;
	const [file, setFile] = useState<{ info: File; patch: string }>();
	const [loadError, setLoadError] = useState("");
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	const [preview, setPreview] = useState<{ plan: Plan; patch: string }>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: a cleanup can remove the open reply's snapshot.
	useEffect(() => {
		if (!server) return;
		let active = true;
		setFile(undefined);
		setLoadError("");
		setPreview(undefined);
		Promise.all([server.list({ entry }, BACKGROUND_CONTEXT), server.diff({ entry, fileId }, BACKGROUND_CONTEXT)])
			.then(([listing, { patch }]) => {
				if (!active) return;
				const info = listing.files.find((item) => item.fileId === fileId);
				if (!info) throw new Error("此文件的改动记录已不可用。");
				setFile({ info, patch });
			})
			.catch((error) => {
				if (active) setLoadError(errorText(error));
			});
		return () => {
			active = false;
		};
	}, [server, entry, fileId, pruned]);

	async function perform(action: () => Promise<void>) {
		setBusy(true);
		setNotice("");
		try {
			await action();
		} catch (error) {
			setPreview(undefined);
			setNotice(errorText(error));
		} finally {
			setBusy(false);
		}
	}

	const path = file?.info.path;
	const counts = file && (file.info.truncated ? "统计超限" : `+${file.info.additions} −${file.info.deletions}`);
	const patch = preview?.patch ?? file?.patch ?? "";
	const truncated = patch.endsWith("\n… 差异已截断");
	const lines = useMemo(() => patchLines(patch.replace(/\n… 差异已截断$/, "")), [patch]);
	return (
		<SidePanel
			title="文件改动"
			onClose={() => {
				if (!busy) closePanel();
			}}
			testId="file-change-panel"
		>
			<div className="stack tr-file-panel">
				{loadError ? (
					<p role="alert">{loadError}</p>
				) : !file ? (
					<output>正在读取差异…</output>
				) : (
					<>
						<header>
							<strong translate="no">{path}</strong>
							<span className="muted">{counts}</span>
						</header>
						{notice && <output>{notice}</output>}
						<div className="inline-form">
							{preview ? (
								<>
									<button
										type="button"
										className="button"
										disabled={busy}
										onClick={() => setPreview(undefined)}
									>
										取消
									</button>
									<button
										type="button"
										className="button danger"
										disabled={busy}
										onClick={() => {
											if (!server) return;
											void perform(async () => {
												const { planId, confirmationToken } = preview.plan;
												const result = await server.executeRestore(
													{ planId, confirmationToken, operationId: planId },
													BACKGROUND_CONTEXT,
												);
												setPreview(undefined);
												setNotice(`已恢复 ${result.count} 个文件`);
											});
										}}
									>
										确认回退
									</button>
								</>
							) : (
								<button
									type="button"
									className="button"
									disabled={busy}
									data-testid="rollback-file"
									onClick={() => {
										if (!server) return;
										void perform(async () => {
											const plan = await server.previewFileRollback({ entry, fileId }, BACKGROUND_CONTEXT);
											if (!plan.confirmationToken) {
												setNotice(plan.steps[0]?.conflict || "文件已是目标状态，无需回退。");
												return;
											}
											const { patch } = await server.previewDiff(
												{ planId: plan.planId, fileId },
												BACKGROUND_CONTEXT,
											);
											setPreview({ plan, patch });
										});
									}}
								>
									回退此文件
								</button>
							)}
						</div>
						{preview && <p>回退预览 · 当前内容到本轮开始前</p>}
						{lines.length ? (
							<LinesBlock lines={lines} language={file.info.path} />
						) : (
							<p className="muted">{patch || "没有可显示的差异。"}</p>
						)}
						{truncated && <p className="muted">差异较长，仅显示前一部分。</p>}
					</>
				)}
			</div>
		</SidePanel>
	);
}
