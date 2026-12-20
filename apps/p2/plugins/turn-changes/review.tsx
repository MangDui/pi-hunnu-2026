import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { ChevronIcon, DiffBlock, FileIcon, RestoreIcon, useObject, useReadable } from "@p2/app/v1/web";
import { useEffect, useId, useRef, useState } from "react";
import { TurnChanges } from "./contract.ts";
import { openFileChange } from "./file-change-panel.tsx";
import { openPruneSheet } from "./prune-sheet.tsx";

import "./review.css";

export function Review({ session, conversation, entry }: { session: string; conversation: number; entry: number }) {
	const listId = useId();
	const [expanded, setExpanded] = useState(true);
	const server = useObject(TurnChanges, { session, conversation }, { variant: "owner" });
	const last = useReadable(server?.last);
	const restored = useReadable(server?.workspaceRestored);
	const pruned = useReadable(server?.pruned);
	const failure = useReadable(server?.failure);
	type Api = NonNullable<typeof server>;
	type Plan = Awaited<ReturnType<Api["previewFileRollback"]>>;
	const [plan, setPlan] = useState<Plan>();
	const panel = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!plan) return;
		const frame = requestAnimationFrame(() => panel.current?.scrollIntoView({ block: "nearest" }));
		return () => cancelAnimationFrame(frame);
	}, [plan]);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const [options, setOptions] = useState<Awaited<ReturnType<Api["candidates"]>>>();
	const [selected, setSelected] = useState<string[]>([]);
	const [receipt, setReceipt] = useState<{ path: string; text: string }[]>([]);
	const [mode, setMode] = useState("");
	type Listing = Awaited<ReturnType<NonNullable<typeof server>["list"]>>;
	const [data, setData] = useState<Listing>();
	const [error, setError] = useState(false);
	const updated = last === `${conversation}:${entry}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh when the worker finishes saving this answer.
	useEffect(() => {
		if (!server) return;
		let active = true;
		server.list({ entry }, BACKGROUND_CONTEXT).then(
			(result) => {
				if (active) {
					setData(result);
					setError(false);
				}
			},
			() => {
				if (active) setError(true);
			},
		);
		return () => {
			active = false;
		};
	}, [server, entry, updated, restored, pruned]);
	if (!server) return null;
	if (failure?.conversation === conversation && failure.entry === entry)
		return (
			<section className="turn-review tr-status" aria-label="恢复点状态">
				<strong>本轮未建立恢复点</strong>
				<output className="muted">{failure.message}</output>
			</section>
		);
	if (error) return <p className="muted">无法读取改动记录</p>;
	if (!data?.files.length) return null;
	async function perform(action: () => Promise<void>) {
		if (busy) return;
		setBusy(true);
		setNotice("");
		setReceipt([]);
		setPlan(undefined);
		try {
			await action();
		} catch (error) {
			setNotice(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	}
	const history = (scope: string) =>
		perform(async () => {
			if (scope !== "selected") setOptions(undefined);
			setMode(`恢复到这条回复结束时${data.savedAt ? ` · ${new Date(data.savedAt).toLocaleString()}` : ""}`);
			setPlan(
				await server.previewReplyRestore(
					{ entry, scope, fileIds: scope === "selected" ? selected : [] },
					BACKGROUND_CONTEXT,
				),
			);
		});
	const changed = new Set(plan?.steps.map((step) => step.fileId));
	const unchanged =
		plan && options ? options.filter((f) => selected.includes(f.fileId) && !changed.has(f.fileId)) : [];
	const totals = data.files.reduce(
		(sum, file) => ({
			additions: sum.additions + file.additions,
			deletions: sum.deletions + file.deletions,
			truncated: sum.truncated || file.truncated,
		}),
		{ additions: 0, deletions: 0, truncated: false },
	);
	return (
		<section className="turn-review" data-testid="turn-changes">
			<button
				type="button"
				className="tr-header"
				aria-expanded={expanded}
				aria-controls={listId}
				onClick={() => setExpanded(!expanded)}
			>
				<span>{`本次改动 ${data.files.length} 个文件`}</span>
				{!totals.truncated && <Stats {...totals} />}
				<span className="tr-chevron">
					<ChevronIcon />
				</span>
			</button>
			{data.skipped > 0 && (
				<p className="muted">
					另有 {data.skipped} 个文件未覆盖，仅支持 10 MiB 以内的普通文本文件。未覆盖的文件无法回退。
				</p>
			)}
			<div id={listId} hidden={!expanded}>
				{data.files.map((file) => (
					<button
						key={file.fileId}
						type="button"
						className="tr-file-button"
						data-testid="open-file-change"
						onClick={() => openFileChange(conversation, entry, file.fileId)}
					>
						<FileLabel
							path={file.path}
							action={file.kind === "added" ? "新增" : file.kind === "deleted" ? "删除" : "修改"}
							external={/^(?:[a-z]:)?\//i.test(file.path)}
							stats={file}
						/>
					</button>
				))}
			</div>
			{data.restoredAt > 0 && <p className="muted">最近恢复 · {new Date(data.restoredAt).toLocaleString()}</p>}
			{data.checkpointId && (
				<details className="tr-history">
					<summary data-testid="restore-history">
						<RestoreIcon />
						恢复文件到此处
						<span className="tr-chevron">
							<ChevronIcon />
						</span>
					</summary>
					<p className="muted">
						{data.savedAt ? `目标快照 · ${new Date(data.savedAt).toLocaleString()}。` : ""}
						回到这条回复结束时的文件状态。批量恢复仅限项目内受管理的文本文件。
					</p>
					<div className="tr-actions">
						<button
							type="button"
							data-testid="choose-files"
							disabled={busy}
							onClick={() =>
								void perform(async () => {
									setSelected([]);
									setOptions(undefined);
									setOptions(await server.candidates({ entry }, BACKGROUND_CONTEXT));
								})
							}
						>
							指定文件
						</button>
						<button type="button" disabled={busy} onClick={() => void history("since")}>
							此后任务修改的文件
						</button>
						<button
							type="button"
							data-testid="restore-all"
							disabled={busy}
							onClick={() => void history("workspace")}
						>
							全部受管理文件
						</button>
					</div>
					{options && (
						<div>
							<div className="tr-options">
								{options.map((f) => (
									<label key={f.fileId} data-status={f.status}>
										<input
											type="checkbox"
											disabled={busy || f.status === "unavailable"}
											checked={selected.includes(f.fileId)}
											onChange={(e) => {
												setPlan(undefined);
												setSelected(
													e.target.checked
														? [...selected, f.fileId]
														: selected.filter((s) => s !== f.fileId),
												);
											}}
										/>
										<span translate="no">{f.path}</span>
										<small>
											{f.status === "same" ? "✓ 已一致" : f.status === "different" ? "有差异" : "无法比较"}
										</small>
									</label>
								))}
							</div>
							<button
								type="button"
								data-testid="preview-selected"
								disabled={busy || !selected.length}
								onClick={() => void history("selected")}
							>
								预览所选文件 ({selected.length})
							</button>
						</div>
					)}
				</details>
			)}
			{data.checkpointId && (
				<footer className="tr-footer">
					<button
						type="button"
						data-testid="open-prune"
						disabled={busy}
						onClick={() => openPruneSheet(conversation, entry)}
					>
						清除更早的恢复点
					</button>
				</footer>
			)}
			{busy && <output>正在校验文件…</output>}
			{notice && <output>{notice}</output>}
			{receipt.length > 0 && (
				<div className="tr-receipt" data-testid="restore-result">
					<strong>恢复完成时的磁盘内容 · 已校验</strong>
					{receipt.map((item) => (
						<div key={item.path}>
							<span translate="no">{item.path}</span>
							<pre translate="no">{item.text}</pre>
						</div>
					))}
				</div>
			)}
			{plan && (
				<div data-testid="restore-plan" ref={panel} className="tr-plan">
					<strong>{mode}</strong>
					<p>
						{options ? `已选择 ${selected.length} 个文件，` : ""}
						{plan.steps.some((s) => s.conflict) ? "存在冲突，无法恢复" : `预计恢复 ${plan.steps.length} 个文件`}
					</p>
					{unchanged.map((f) => (
						<p className="tr-same" key={f.fileId}>
							<span translate="no">{f.path}</span> ✓ 已一致
						</p>
					))}
					{!plan.steps.length && <p>文件已是目标状态，无需恢复。若要恢复到更早版本，请检查文件名和目标回复。</p>}
					{plan.steps.length > 20 && <p className="muted">仅展示前 20 个文件的内容摘要，可展开各文件查看差异。</p>}
					{plan.steps.map((step) =>
						step.conflict ? (
							<p key={step.fileId} role="alert">
								{step.path} · {step.conflict}
							</p>
						) : !plan.confirmationToken ? (
							<p key={step.fileId}>
								{step.action} · {step.path}
							</p>
						) : (
							<FileRow
								key={plan.planId + step.fileId}
								comparison={plan.comparisons.find((c) => c.fileId === step.fileId)}
								action={step.action}
								external={step.external}
								path={step.path}
								load={() =>
									server
										.previewDiff({ planId: plan.planId, fileId: step.fileId }, BACKGROUND_CONTEXT)
										.then((r) => r.patch)
								}
							/>
						),
					)}
					{plan.confirmationToken ? (
						<p>确认后将写入磁盘，聊天记录保留。预览两分钟内有效。</p>
					) : (
						plan.steps.length > 0 && <p>存在冲突，未修改任何文件。</p>
					)}
					<button type="button" data-testid="cancel-restore" onClick={() => setPlan(undefined)}>
						取消
					</button>
					<button
						disabled={!plan.confirmationToken || busy}
						type="button"
						data-testid="apply-restore"
						onClick={() =>
							void perform(async () => {
								const result = await server.executeRestore(
									{
										planId: plan.planId,
										confirmationToken: plan.confirmationToken,
										operationId: plan.planId,
									},
									BACKGROUND_CONTEXT,
								);
								setNotice(`已恢复 ${result.count} 个文件 · 聊天中的历史内容保持不变`);
								setReceipt(
									plan.steps.slice(0, 20).map((step) => ({
										path: step.path,
										text: plan.comparisons.find((c) => c.fileId === step.fileId)?.targetText ?? "已校验",
									})),
								);
								setOptions(undefined);
							})
						}
					>
						确认恢复
					</button>
				</div>
			)}
		</section>
	);
}
type Counts = { additions: number; deletions: number; truncated: boolean };
function Stats({ additions, deletions, truncated }: Counts) {
	return truncated ? (
		<span className="muted">统计超限</span>
	) : (
		<span className="tr-stats" translate="no">
			<span>+{additions}</span>
			<span>−{deletions}</span>
		</span>
	);
}
function FileRow({
	comparison,
	action,
	path,
	external,
	stats,
	load,
}: {
	comparison?: { currentText: string; targetText: string };
	action: string;
	path: string;
	external: boolean;
	stats?: Counts;
	load: () => Promise<string>;
}) {
	const [patch, setPatch] = useState<string>();
	return (
		<>
			<details
				className="tr-file"
				onToggle={(event) => {
					if (event.currentTarget.open && patch === undefined) {
						setPatch("读取中…");
						load().then(
							(value) => {
								const start = value.search(/^@@ /m);
								setPatch(start < 0 ? value : value.slice(start).replace(/\n$/, ""));
							},
							() => setPatch("差异读取失败"),
						);
					}
				}}
			>
				<summary title={path}>
					<FileLabel path={path} action={action} external={external} stats={stats} />
				</summary>
				{patch !== undefined && <DiffBlock diff={patch} />}
			</details>
			{comparison && (
				<div className="tr-compare">
					<span>当前版本</span>
					<pre translate="no">{comparison.currentText}</pre>
					<span>目标版本</span>
					<pre translate="no">{comparison.targetText}</pre>
				</div>
			)}
		</>
	);
}

function FileLabel({
	path,
	action,
	external,
	stats,
}: {
	path: string;
	action: string;
	external: boolean;
	stats?: Counts | undefined;
}) {
	const split = path.lastIndexOf("/") + 1;
	return (
		<>
			<FileIcon />
			<span className="tr-path" translate="no">
				<span>{path.slice(split)}</span>
				{split > 0 && <small>{path.slice(0, split)}</small>}
			</span>
			{external && <span className="tr-external">[外部]</span>}
			<span className="tr-kind">{action}</span>
			{stats && <Stats {...stats} />}
			<span className="tr-chevron">
				<ChevronIcon />
			</span>
		</>
	);
}
