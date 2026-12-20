// Select a real checkpoint patch, or preview and confirm a step restore through turn-changes.
import { BACKGROUND_CONTEXT as ctx } from "@p2/app/v1";
import { errorText, useObject } from "@p2/app/v1/web";
import { useState } from "react";
import { TurnChanges } from "../turn-changes/contract.ts";

type Target = { session: string; conversation: number };
type Add = (input: { kind: "diff"; label: string; text: string }) => Promise<void>;
export function FileReferences({ session, conversation, onAdd }: Target & { onAdd: Add }) {
	const review = useObject(TurnChanges, { session, conversation });
	const [entries, setEntries] = useState<{ entry: string; summary: string }[]>([]);
	const [error, setError] = useState("");
	if (review?.variant !== "owner") return <p>请由所有者选择文件差异。</p>;
	return (
		<div>
			<button
				type="button"
				className="button"
				onClick={() =>
					void review
						.listCheckpoints(ctx)
						.then((items) => {
							setEntries(items);
							setError(items.length ? "" : "没有可引用的恢复点");
						})
						.catch((e) => setError(errorText(e)))
				}
			>
				列出文件改动
			</button>
			{entries.map((item) => (
				<div key={item.entry}>
					#{item.entry} {item.summary.slice(0, 80)}
					<StepReview session={session} conversation={conversation} entry={Number(item.entry)} onAdd={onAdd} />
				</div>
			))}
			{error}
		</div>
	);
}
export function StepReview({ session, conversation, entry, onAdd }: Target & { entry: number; onAdd?: Add }) {
	const review = useObject(TurnChanges, { session, conversation });
	const [files, setFiles] = useState<{ fileId: string; path: string }[]>([]);
	const [patch, setPatch] = useState<{ text: string; label: string }>();
	const [preview, setPreview] = useState<{
		planId: string;
		confirmationToken: string;
		steps: { action: string; path: string; conflict: string }[];
	}>();
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	if (review?.variant !== "owner") return null;
	const run = (fn: () => Promise<void>) => {
		setBusy(true);
		setNotice("");
		void fn()
			.catch((e) => setNotice(errorText(e)))
			.finally(() => setBusy(false));
	};
	return (
		<div className="team-chat-panel-section">
			<button
				type="button"
				className="text-action"
				disabled={busy}
				onClick={() =>
					run(async () => {
						const result = await review.list({ entry }, ctx);
						setFiles(result.files);
						setPatch(undefined);
						setPreview(undefined);
						if (!result.available) setNotice("无恢复点或已清理，无法恢复此步骤。");
					})
				}
			>
				查看文件差异
			</button>
			{files.map((file) => (
				<button
					type="button"
					className="text-action"
					disabled={busy}
					key={file.fileId}
					onClick={() =>
						run(async () =>
							setPatch({
								label: file.path,
								text: (await review.diff({ entry, fileId: file.fileId }, ctx)).patch,
							}),
						)
					}
				>
					{file.path}
				</button>
			))}
			{patch && (
				<>
					<pre>{patch.text}</pre>
					{onAdd && (
						<button
							type="button"
							className="button"
							disabled={busy}
							onClick={() =>
								run(async () => {
									await onAdd({ kind: "diff", ...patch });
									setNotice("已引用所选差异");
								})
							}
						>
							引用这份差异
						</button>
					)}
				</>
			)}
			{!onAdd && files.length > 0 && (
				<button
					type="button"
					className="button"
					disabled={busy}
					onClick={() =>
						run(async () => {
							const result = await review.previewReplyRestore({ entry, scope: "workspace", fileIds: [] }, ctx);
							setPreview(result);
							if (!result.steps.length) setNotice("文件已是目标状态");
						})
					}
				>
					预览恢复到此步（受管理项目文件）
				</button>
			)}
			{preview && preview.steps.length > 0 && (
				<div>
					{preview.steps.map((step) => (
						<p key={step.path}>
							{step.action} {step.path} {step.conflict}
						</p>
					))}
					<button
						type="button"
						className="button"
						disabled={busy || !preview.confirmationToken}
						onClick={() =>
							run(async () => {
								await review.executeRestore(
									{
										planId: preview.planId,
										confirmationToken: preview.confirmationToken,
										operationId: preview.planId,
									},
									ctx,
								);
								setPreview(undefined);
								setNotice("已恢复文件，请核对后续步骤。");
							})
						}
					>
						确认恢复文件
					</button>
					<button type="button" className="text-action" disabled={busy} onClick={() => setPreview(undefined)}>
						取消
					</button>
				</div>
			)}
			{notice && <output>{notice}</output>}
		</div>
	);
}
