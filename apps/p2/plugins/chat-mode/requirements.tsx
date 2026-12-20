// Requirement drafts and version history.
import { plainReferences } from "@p2/app/v1";
import { errorText } from "@p2/app/v1/web";
import { useState } from "react";
import type { RequirementDraft, RequirementFields } from "./discussion-contract.ts";

const stringsFromLines = (value: string) =>
	value
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
const linesFromStrings = (value: string[]) => value.join("\n");
export function RequirementPanel({
	requirements,
	discussionId,
	canWrite,
	onUpdate,
	onConfirm,
}: {
	requirements: RequirementDraft[];
	discussionId: string;
	canWrite: boolean;
	onUpdate: (requirement: RequirementDraft, fields: RequirementFields) => Promise<void>;
	onConfirm: (requirement: RequirementDraft) => Promise<void>;
}) {
	const [selectedId, setSelectedId] = useState<string>();
	const visible = requirements.filter((entry) => entry.discussionId === discussionId);
	const draft = visible.find((entry) => entry.id === selectedId) ?? visible[0];
	if (!visible.length) return <p className="empty-note">还没有需求。回到「讨论」页，多选消息后点「整理需求」。</p>;
	return (
		<div className="team-chat-requirements">
			<label className="field">
				<span className="label">需求草稿</span>
				<select
					className="input"
					value={draft?.id ?? ""}
					onChange={(event) => setSelectedId(event.target.value || undefined)}
				>
					{visible.map((entry) => (
						<option key={entry.id} value={entry.id}>
							{entry.title} · v{entry.version} · {entry.status === "confirmed" ? "已确认" : "草稿"}
						</option>
					))}
				</select>
			</label>
			{draft ? (
				<RequirementEditor
					key={`${draft.id}:${draft.version}`}
					requirement={draft}
					canWrite={canWrite}
					onUpdate={onUpdate}
					onConfirm={onConfirm}
				/>
			) : (
				<p className="muted small">选择当前讨论的一份草稿查看、编辑并确认。未确认的草稿不会用于生成计划。</p>
			)}
		</div>
	);
}

function RequirementEditor({
	requirement,
	canWrite,
	onUpdate,
	onConfirm,
}: {
	requirement: RequirementDraft;
	canWrite: boolean;
	onUpdate: (requirement: RequirementDraft, fields: RequirementFields) => Promise<void>;
	onConfirm: (requirement: RequirementDraft) => Promise<void>;
}) {
	const [title, setTitle] = useState(requirement.title);
	const [goals, setGoals] = useState(linesFromStrings(requirement.goals));
	const [confirmed, setConfirmed] = useState(linesFromStrings(requirement.confirmedRequirements));
	const [constraints, setConstraints] = useState(linesFromStrings(requirement.constraints));
	const [open, setOpen] = useState(linesFromStrings(requirement.openQuestions));
	const [acceptance, setAcceptance] = useState(linesFromStrings(requirement.acceptance));
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const fields = (): RequirementFields => ({
		title,
		goals: stringsFromLines(goals),
		confirmedRequirements: stringsFromLines(confirmed),
		constraints: stringsFromLines(constraints),
		openQuestions: stringsFromLines(open),
		acceptance: stringsFromLines(acceptance),
	});
	return (
		<div className="team-chat-requirement-editor">
			<header className="team-chat-req-head">
				<strong>{requirement.title}</strong>
				<span className={`team-chat-status ${requirement.status}`}>
					v{requirement.version} · {requirement.status === "confirmed" ? "已确认" : "草稿"}
				</span>
			</header>
			{requirement.confirmedAt && (
				<p className="muted small">
					{requirement.confirmedBy ?? "成员"} 于 {new Date(requirement.confirmedAt).toLocaleString()} 确认
				</p>
			)}
			<label className="field">
				<span className="label">标题</span>
				<input
					className="input"
					value={title}
					disabled={!canWrite || pending}
					onChange={(event) => setTitle(event.target.value)}
				/>
			</label>
			<RequirementField label="目标（每行一条）" value={goals} onChange={setGoals} disabled={!canWrite || pending} />
			<RequirementField
				label="已确认要求（每行一条）"
				value={confirmed}
				onChange={setConfirmed}
				disabled={!canWrite || pending}
			/>
			<RequirementField
				label="约束（每行一条）"
				value={constraints}
				onChange={setConstraints}
				disabled={!canWrite || pending}
			/>
			<RequirementField
				label="未决问题（每行一条，供人决定）"
				value={open}
				onChange={setOpen}
				disabled={!canWrite || pending}
			/>
			<RequirementField
				label="验收条件（每行一条）"
				value={acceptance}
				onChange={setAcceptance}
				disabled={!canWrite || pending}
			/>
			{canWrite && (
				<div className="team-chat-controls">
					<button
						type="button"
						className="button"
						disabled={pending}
						onClick={() => {
							setPending(true);
							setError("");
							setNotice("");
							void onUpdate(requirement, fields())
								.then(() => setNotice("已保存为新版本。"))
								.catch((reason) => setError(errorText(reason)))
								.finally(() => setPending(false));
						}}
					>
						保存新版本
					</button>
					<button
						type="button"
						className="button primary"
						disabled={pending || (!stringsFromLines(confirmed).length && !stringsFromLines(goals).length)}
						onClick={() => {
							setPending(true);
							setError("");
							setNotice("");
							const saveFirst =
								JSON.stringify(fields()) ===
								JSON.stringify({
									title: requirement.title,
									goals: requirement.goals,
									confirmedRequirements: requirement.confirmedRequirements,
									constraints: requirement.constraints,
									openQuestions: requirement.openQuestions,
									acceptance: requirement.acceptance,
								});
							void (
								saveFirst
									? onConfirm(requirement)
									: onUpdate(requirement, fields()).then(() =>
											onConfirm({ ...requirement, ...fields(), version: requirement.version + 1 }),
										)
							)
								.then(() => setNotice("需求已确认。未决问题仍需人工处理。"))
								.catch((reason) => setError(errorText(reason)))
								.finally(() => setPending(false));
						}}
					>
						确认需求
					</button>
				</div>
			)}
			{(error || notice) && <output className={error ? "form-error" : "form-notice"}>{error || notice}</output>}
			<p className="muted small">
				未确认前不会用于生成计划。未决问题不会自动替人决定；确认计划前仍需在草稿里明确并保存。
			</p>
			<details className="team-chat-details">
				<summary>出处（{requirement.sources.length}）与版本记录</summary>
				<ul className="team-chat-source-list">
					{requirement.sources.map((source) => (
						<li key={source.messageId}>
							<strong>{source.author}</strong>：{plainReferences(source.text).slice(0, 200)}
						</li>
					))}
				</ul>
				<ul className="team-chat-history-list">
					{requirement.history.map((entry, index) => (
						<li key={`${entry.version}:${index}`}>
							v{entry.version} · {entry.author} · {new Date(entry.at).toLocaleString()} · {entry.summary}
							{entry.fields && (
								<details>
									<summary>与当前版本对比</summary>
									{Object.entries(entry.fields).map(([key, value]) => {
										const current = Object.entries(fields()).find(([k]) => k === key)?.[1];
										const label = (
											{
												title: "标题",
												goals: "目标",
												confirmedRequirements: "已确认要求",
												constraints: "约束",
												openQuestions: "未决问题",
												acceptance: "验收条件",
											} as Record<string, string>
										)[key];
										return JSON.stringify(value) !== JSON.stringify(current) ? (
											<p key={key}>
												{label} · {String(value)} → {String(current)}
											</p>
										) : null;
									})}
									{canWrite && entry.version !== requirement.version && (
										<button
											type="button"
											className="button"
											disabled={pending}
											onClick={() => {
												if (!entry.fields) return;
												setPending(true);
												void onUpdate(requirement, entry.fields)
													.catch((reason) => setError(errorText(reason)))
													.finally(() => setPending(false));
											}}
										>
											恢复为新草稿
										</button>
									)}
								</details>
							)}
						</li>
					))}
				</ul>
			</details>
		</div>
	);
}

function RequirementField({
	label,
	value,
	onChange,
	disabled,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	disabled: boolean;
}) {
	return (
		<label className="field">
			<span className="label">{label}</span>
			<textarea
				className="input"
				rows={3}
				value={value}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value)}
			/>
		</label>
	);
}
