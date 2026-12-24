// Shared standalone and discussion plan manager.
import { BACKGROUND_CONTEXT } from "@p2/app/v1";
import { errorText, useObject, useReadable } from "@p2/app/v1/web";
import { useEffect, useState } from "react";
import { PlanBoard } from "../plan/contract.ts";
import type { Plan, SkillRecommendation } from "../plan/project-store.ts";
import type { RequirementDraft } from "./discussion-contract.ts";
import { StepReview } from "./review.tsx";
export function PlanPanel({
	session,
	conversation,
	canEdit,
	requirements,
}: {
	session: string;
	conversation: number;
	canEdit: boolean;
	requirements: RequirementDraft[];
}) {
	const board = useObject(PlanBoard, session ? { session, conversation } : undefined);
	const state = useReadable(board?.snapshot);
	const writer = canEdit && board?.variant === "owner" ? board : undefined;
	const [task, setTask] = useState("");
	const [requirementId, setRequirementId] = useState("");
	const [selectedPlanId, setSelectedPlanId] = useState<string>();
	const [questions, setQuestions] = useState<{ id: string; question: string; options: string[]; multi: boolean }[]>(
		[],
	);
	const [answers, setAnswers] = useState<Record<string, string[]>>({});
	const [editing, setEditing] = useState<
		{
			id: string;
			title: string;
			detail: string;
			expectedFiles: string;
			skills: string;
			waitForConfirmation?: boolean;
		}[]
	>([]);
	const [editingVersion, setEditingVersion] = useState(0);
	const [editingTitle, setEditingTitle] = useState("");
	const [mode, setMode] = useState<"auto" | "step" | "custom">("step");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [pending, setPending] = useState(false);
	const [selectedRecommendations, setSelectedRecommendations] = useState<string[]>([]);
	const [recommendationStep, setRecommendationStep] = useState("");
	const [stopArmed, setStopArmed] = useState(false);
	const plans = state?.plans ?? [];
	const selected =
		plans.find((entry) => entry.id === selectedPlanId) ??
		plans.find((entry) => entry.id === state?.current?.planId) ??
		plans[0];
	const confirmedRequirements = requirements.filter(
		(entry) => entry.status === "confirmed" && entry.openQuestions.length === 0,
	);
	const runningPlanId =
		selected && state?.current?.planId === selected.id && state.current.status === "running"
			? selected.id
			: undefined;
	useEffect(() => {
		if (state?.errors.length) setError(state.errors[0] ?? "");
	}, [state?.errors]);
	useEffect(() => {
		if (selected?.mode) setMode(selected.mode);
	}, [selected?.mode]);
	useEffect(() => {
		if (runningPlanId && writer) {
			void writer
				.syncStep({ planId: runningPlanId }, BACKGROUND_CONTEXT)
				.catch((reason: unknown) => setError(errorText(reason)));
		}
		return undefined;
	}, [runningPlanId, writer]);
	const run = (action: () => Promise<unknown>, message?: string) => {
		setPending(true);
		setError("");
		setNotice("");
		void action()
			.then(() => {
				if (message) setNotice(message);
			})
			.catch((reason) => setError(errorText(reason)))
			.finally(() => setPending(false));
	};
	const askQuestionsOrGenerate = () => {
		if (!writer) return;
		const chosenRequirement = requirementId || undefined;
		setPending(true);
		setError("");
		setNotice("");
		void writer
			.generateQuestions(
				{ task, ...(chosenRequirement ? { requirementId: chosenRequirement } : {}) },
				BACKGROUND_CONTEXT,
			)
			.then(({ questions: next }) => {
				setQuestions(next);
				setAnswers({});
				if (!next.length)
					return writer.generate(
						{ task, ...(chosenRequirement ? { requirementId: chosenRequirement } : {}) },
						BACKGROUND_CONTEXT,
					);
				return undefined;
			})
			.then((result) => {
				if (result && "planId" in result) setSelectedPlanId(result.planId);
			})
			.catch((reason) => setError(errorText(reason)))
			.finally(() => setPending(false));
	};
	const generateFromAnswers = () => {
		if (!writer) return;
		const list = questions
			.map((question) => {
				const chosen = answers[question.id]?.filter(Boolean) ?? [];
				return chosen.length ? { question: question.question, answer: chosen.join("；") } : undefined;
			})
			.filter((entry): entry is { question: string; answer: string } => entry !== undefined);
		setPending(true);
		setError("");
		setNotice("");
		void writer
			.generate(
				{
					task,
					answers: list,
					pendingQuestions: questions.filter((q) => !answers[q.id]?.length).map((q) => q.question),
					...(requirementId ? { requirementId } : {}),
				},
				BACKGROUND_CONTEXT,
			)
			.then(({ planId }) => {
				setQuestions([]);
				setSelectedPlanId(planId);
				setNotice("已生成候选计划。确认前不会执行。");
			})
			.catch((reason) => setError(errorText(reason)))
			.finally(() => setPending(false));
	};
	const startEditing = (plan: Plan) => {
		const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
		if (!version) return;
		setEditingTitle(plan.title);
		setEditingVersion(plan.currentVersion);
		setEditing(
			version.steps.map((step) => ({
				id: step.id,
				title: step.title,
				detail: step.detail,
				expectedFiles: step.expectedFiles.join(", "),
				skills: step.skills.join(", "),
				waitForConfirmation: step.waitForConfirmation,
			})),
		);
		setNotice("");
	};
	const saveEditing = () => {
		if (!writer || !selected) return;
		run(async () => {
			await writer.editPlan(
				{
					planId: selected.id,
					title: editingTitle,
					version: editingVersion,
					steps: editing.map((step) => ({
						id: step.id,
						title: step.title.trim(),
						waitForConfirmation: step.waitForConfirmation,
						detail: step.detail.trim(),
						expectedFiles: step.expectedFiles
							.split(",")
							.map((item) => item.trim())
							.filter(Boolean),
						skills: step.skills
							.split(",")
							.map((item) => item.trim())
							.filter(Boolean),
					})),
				},
				BACKGROUND_CONTEXT,
			);
			setEditing([]);
		}, "已保存计划的新版本；历史版本和已完成记录保留。");
	};
	const choosePlan = (id: string) => {
		setSelectedPlanId(id);
		setEditing([]);
		setQuestions([]);
		setNotice("");
		setError("");
		setStopArmed(false);
	};
	const applyRecommendations = () => {
		if (!writer || !selected) return;
		const version = selected.versions.find((entry) => entry.version === selected.currentVersion);
		const targetStepId =
			recommendationStep || version?.steps.find((step) => selected.execution[step.id]?.status !== "done")?.id;
		if (!version || !targetStepId) return;
		const names = selectedRecommendations;
		if (!names.length) return;
		setPending(true);
		setError("");
		void writer
			.editPlan(
				{
					planId: selected.id,
					version: selected.currentVersion,
					summary: "选用推荐的技能",
					steps: version.steps.map((step) => ({
						id: step.id,
						title: step.title,
						detail: step.detail,
						expectedFiles: step.expectedFiles,
						waitForConfirmation: step.waitForConfirmation,
						skills: step.id === targetStepId ? [...new Set([...step.skills, ...names])] : step.skills,
					})),
				},
				BACKGROUND_CONTEXT,
			)
			.then(() => {
				setSelectedRecommendations([]);
				setNotice("已把所选技能加入步骤；可随时编辑或跳过。");
			})
			.catch((reason) => setError(errorText(reason)))
			.finally(() => setPending(false));
	};
	return (
		<div className="team-chat-plan">
			{state?.current && !state.current.mine && (
				<p className="form-notice">
					项目已有另一个会话的当前计划（{state.current.status}）。完成或停止它之前，本会话不能选择另一份计划。
				</p>
			)}
			{[error, notice].some(Boolean) && (
				<output className={error ? "form-error" : "form-notice"}>{error || notice}</output>
			)}
			{canEdit && (
				<section className="team-chat-section">
					<h3>从任务或已确认需求生成候选计划</h3>
					<label className="field">
						<span className="label">使用已确认需求（可选）</span>
						<select
							className="input"
							value={requirementId}
							disabled={pending}
							onChange={(event) => setRequirementId(event.target.value)}
						>
							<option value="">手动任务描述</option>
							{confirmedRequirements.map((entry) => (
								<option key={entry.id} value={entry.id}>
									{entry.title} · v{entry.version}
								</option>
							))}
						</select>
					</label>
					<label className="field">
						<span className="label">任务描述</span>
						<textarea
							className="input"
							rows={2}
							value={task}
							maxLength={4000}
							disabled={pending || Boolean(requirementId)}
							placeholder={
								requirementId ? "使用已确认需求，不自动加入讨论或开发历史" : "例如：增加导出 CSV 功能"
							}
							onChange={(event) => setTask(event.target.value)}
						/>
					</label>
					<div className="team-chat-controls">
						<button
							type="button"
							className="button primary"
							disabled={pending || (!task.trim() && !requirementId)}
							onClick={askQuestionsOrGenerate}
						>
							{questions.length ? "重新分析" : "分析并生成候选计划"}
						</button>
						<span className="muted small">生成候选不会执行；已确认且无未决问题的需求不会重复提问。</span>
					</div>
					{questions.length > 0 && (
						<div className="team-chat-question-list">
							{questions.map((question) => (
								<fieldset key={question.id} className="team-chat-question">
									<legend>{question.question}</legend>
									{(() => {
										const chosenAnswers = answers[question.id] ?? [];
										return (
											<>
												{question.options.map((option) => {
													const checked = chosenAnswers.includes(option);
													return (
														<label key={option}>
															<input
																type={question.multi ? "checkbox" : "radio"}
																name={`${question.id}:${option}`}
																checked={checked}
																disabled={pending}
																onChange={() =>
																	setAnswers((all) => ({
																		...all,
																		[question.id]: question.multi
																			? checked
																				? (all[question.id] ?? []).filter(
																						(entry) => entry !== option,
																					)
																				: [...(all[question.id] ?? []), option]
																			: [option],
																	}))
																}
															/>
															<span>{option}</span>
														</label>
													);
												})}
												<input
													className="input"
													placeholder="补充文字（可选；未回答即保留为待确认）"
													value={chosenAnswers.find((entry) => !question.options.includes(entry)) ?? ""}
													disabled={pending}
													onChange={(event) =>
														setAnswers((all) => ({
															...all,
															[question.id]: [
																...(all[question.id] ?? []).filter((entry) =>
																	question.options.includes(entry),
																),
																...(event.target.value.trim() ? [event.target.value] : []),
															],
														}))
													}
												/>
											</>
										);
									})()}
								</fieldset>
							))}
							<button type="button" className="button primary" disabled={pending} onClick={generateFromAnswers}>
								生成候选计划
							</button>
						</div>
					)}
				</section>
			)}
			<section className="team-chat-section">
				<h3>当前计划、候选与历史</h3>
				{plans.length === 0 && <p className="empty-note">还没有计划。</p>}
				<div className="team-chat-plan-list">
					{plans.map((plan) => (
						<button
							type="button"
							key={plan.id}
							className="team-chat-plan-row"
							aria-pressed={selected?.id === plan.id}
							onClick={() => choosePlan(plan.id)}
						>
							<span>{plan.title}</span>
							<span className="muted small">
								v{plan.currentVersion} · {planStatusLabel(plan.status)}
								{state?.current?.planId === plan.id ? " · 当前" : ""}
							</span>
						</button>
					))}
				</div>
			</section>
			{selected && (
				<PlanDetail
					session={session}
					conversation={conversation}
					plan={selected}
					current={state?.current?.planId === selected.id}
					canEdit={Boolean(writer)}
					editing={editing}
					setEditing={setEditing}
					editingTitle={editingTitle}
					setEditingTitle={setEditingTitle}
					onSaveEditing={saveEditing}
					onCancelEditing={() => setEditing([])}
					onStartEditing={() => startEditing(selected)}
					mode={mode}
					setMode={setMode}
					pending={pending}
					setPending={setPending}
					setError={setError}
					setNotice={setNotice}
					stopArmed={stopArmed}
					setStopArmed={setStopArmed}
					run={run}
					writer={writer}
					selectedRecommendations={selectedRecommendations}
					setSelectedRecommendations={setSelectedRecommendations}
					recommendationStep={recommendationStep}
					setRecommendationStep={setRecommendationStep}
					onApplyRecommendations={applyRecommendations}
					onRestored={(id) => {
						setSelectedPlanId(id);
						setNotice("已从所选版本恢复为新的候选草稿；没有写磁盘文件。");
					}}
				/>
			)}
		</div>
	);
}

function planStatusLabel(status: Plan["status"]): string {
	return (
		{
			candidate: "候选",
			confirmed: "已确认",
			running: "执行中",
			paused: "已暂停",
			completed: "已完成",
			stopped: "已停止",
		}[status] ?? status
	);
}

function PlanDetail({
	session,
	conversation,
	plan,
	current,
	canEdit,
	editing,
	setEditing,
	editingTitle,
	setEditingTitle,
	onSaveEditing,
	onCancelEditing,
	onStartEditing,
	mode,
	setMode,
	pending,
	setPending,
	setError,
	setNotice,
	stopArmed,
	setStopArmed,
	run,
	writer,
	selectedRecommendations,
	setSelectedRecommendations,
	recommendationStep,
	setRecommendationStep,
	onApplyRecommendations,
	onRestored,
}: {
	session: string;
	conversation: number;
	plan: Plan;
	current: boolean;
	canEdit: boolean;
	editing: {
		id: string;
		title: string;
		detail: string;
		expectedFiles: string;
		skills: string;
		waitForConfirmation?: boolean;
	}[];
	setEditing: (
		value: {
			id: string;
			title: string;
			detail: string;
			expectedFiles: string;
			skills: string;
			waitForConfirmation?: boolean;
		}[],
	) => void;
	editingTitle: string;
	setEditingTitle: (value: string) => void;
	onSaveEditing: () => void;
	onCancelEditing: () => void;
	onStartEditing: () => void;
	mode: "auto" | "step" | "custom";
	setMode: (value: "auto" | "step" | "custom") => void;
	pending: boolean;
	setPending: (value: boolean) => void;
	setError: (value: string) => void;
	setNotice: (value: string) => void;
	stopArmed: boolean;
	setStopArmed: (value: boolean) => void;
	run: (action: () => Promise<unknown>, message?: string) => void;
	writer:
		| {
				confirmPlan(
					input: { planId: string; version: number; mode: "auto" | "step" | "custom" },
					ctx: typeof BACKGROUND_CONTEXT,
				): Promise<unknown>;
				pausePlan(input: { planId: string }, ctx: typeof BACKGROUND_CONTEXT): Promise<unknown>;
				stopPlan(input: { planId: string }, ctx: typeof BACKGROUND_CONTEXT): Promise<unknown>;
				startNext(
					input: { planId: string; revision: number },
					ctx: typeof BACKGROUND_CONTEXT,
				): Promise<{ stepId: string | null; completed: boolean }>;
				syncStep(input: { planId: string }, ctx: typeof BACKGROUND_CONTEXT): Promise<{ status: string }>;
				recoverStep(input: { planId: string }, ctx: typeof BACKGROUND_CONTEXT): Promise<unknown>;
				skipStep(input: { planId: string; stepId: string }, ctx: typeof BACKGROUND_CONTEXT): Promise<unknown>;
				retryStep(input: { planId: string; stepId: string }, ctx: typeof BACKGROUND_CONTEXT): Promise<unknown>;
				restoreVersion(
					input: { planId: string; version: number },
					ctx: typeof BACKGROUND_CONTEXT,
				): Promise<{ planId: string }>;
				recommendSkills(
					input: { planId: string },
					ctx: typeof BACKGROUND_CONTEXT,
				): Promise<{ recommendations: SkillRecommendation[] }>;
		  }
		| undefined;
	selectedRecommendations: string[];
	setSelectedRecommendations: (value: string[]) => void;
	recommendationStep: string;
	setRecommendationStep: (value: string) => void;
	onApplyRecommendations: () => void;
	onRestored: (planId: string) => void;
}) {
	const version = plan.versions.find((entry) => entry.version === plan.currentVersion);
	const isReadOnly = !canEdit || plan.status === "running" || plan.status === "completed" || plan.status === "stopped";
	const [keywords, setKeywords] = useState("");
	const recommendations = plan.recommendationVersion === plan.currentVersion ? plan.recommendations : [];
	const steps = version?.steps ?? [];
	const firstPending = steps.find((step) => plan.execution[step.id]?.status === "pending");
	const failed = steps.find(
		(step) => plan.execution[step.id]?.status === "failed" || plan.execution[step.id]?.status === "skipped",
	);
	const moveStep = (index: number, delta: number) => {
		const next = [...editing];
		const target = index + delta;
		if (target < 0 || target >= next.length) return;
		const [entry] = next.splice(index, 1);
		if (entry) next.splice(target, 0, entry);
		setEditing(next);
	};
	const updateStep = (index: number, change: Partial<(typeof editing)[number]>) => {
		setEditing(editing.map((step, at) => (at === index ? { ...step, ...change } : step)));
	};
	return (
		<section className="team-chat-section team-chat-plan-detail">
			<header className="team-chat-req-head">
				<h3>{plan.title}</h3>
				<span className="muted small">
					v{plan.currentVersion} · {planStatusLabel(plan.status)}
					{current ? " · 当前计划" : ""}
				</span>
			</header>
			{plan.restoredFrom && (
				<p className="muted small">
					恢复自计划 {plan.restoredFrom.planId.slice(0, 8)} 的 v{plan.restoredFrom.version}
					；只恢复为新草稿，没有写文件。
				</p>
			)}
			{plan.pendingQuestions?.map((q) => (
				<p key={q}>待确认 · {q}</p>
			))}
			{plan.pausedReason && <p className="form-notice">{plan.pausedReason}</p>}
			{canEdit && !isReadOnly && (
				<div className="team-chat-controls">
					<button type="button" className="button" disabled={pending} onClick={onStartEditing}>
						编辑步骤
					</button>
				</div>
			)}
			{editing.length > 0 ? (
				<div className="team-chat-step-editor">
					<label className="field">
						<span className="label">计划标题</span>
						<input
							className="input"
							value={editingTitle}
							onChange={(event) => setEditingTitle(event.target.value)}
						/>
					</label>
					{editing.map((step, index) => (
						<div key={step.id} className="team-chat-step-card">
							<label className="team-chat-check">
								<input
									type="checkbox"
									checked={!!step.waitForConfirmation}
									onChange={(event) => updateStep(index, { waitForConfirmation: event.target.checked })}
								/>
								自定义模式下在此步前确认
							</label>
							<span className="muted small">步骤标识 {step.id}</span>
							<input
								className="input"
								aria-label={`步骤 ${index + 1} 标题`}
								value={step.title}
								onChange={(event) => updateStep(index, { title: event.target.value })}
							/>
							<textarea
								className="input"
								rows={2}
								aria-label={`步骤 ${index + 1} 说明`}
								value={step.detail}
								onChange={(event) => updateStep(index, { detail: event.target.value })}
							/>
							<input
								className="input"
								placeholder="预计文件，逗号分隔"
								value={step.expectedFiles}
								onChange={(event) => updateStep(index, { expectedFiles: event.target.value })}
							/>
							<input
								className="input"
								placeholder="选用技能，逗号分隔"
								value={step.skills}
								onChange={(event) => updateStep(index, { skills: event.target.value })}
							/>
							<div className="team-chat-controls">
								<button
									type="button"
									className="text-action"
									disabled={index === 0}
									onClick={() => moveStep(index, -1)}
								>
									上移
								</button>
								<button
									type="button"
									className="text-action"
									disabled={index === editing.length - 1}
									onClick={() => moveStep(index, 1)}
								>
									下移
								</button>
								<button
									type="button"
									className="text-action danger"
									disabled={editing.length === 1}
									onClick={() => setEditing(editing.filter((_, at) => at !== index))}
								>
									删除
								</button>
							</div>
						</div>
					))}
					<div className="team-chat-controls">
						<button
							type="button"
							className="button"
							onClick={() =>
								setEditing([
									...editing,
									{
										id: `step-${Date.now()}-${editing.length + 1}`,
										title: "新步骤",
										detail: "描述这一步要做什么。",
										expectedFiles: "",
										skills: "",
									},
								])
							}
						>
							添加后续步骤
						</button>
						<button type="button" className="button primary" disabled={pending} onClick={onSaveEditing}>
							保存为新版本
						</button>
						<button type="button" className="text-action" disabled={pending} onClick={onCancelEditing}>
							取消编辑
						</button>
					</div>
				</div>
			) : (
				<ol className="team-chat-steps">
					{steps.map((step, index) => {
						const record = plan.execution[step.id];
						return (
							<li key={step.id} data-status={record?.status ?? "pending"}>
								<div className="team-chat-req-head">
									<strong>
										{index + 1}. {step.title}
										{step.waitForConfirmation ? " · 需确认" : ""}
									</strong>
									<span className={`team-chat-status ${record?.status ?? "pending"}`}>
										{stepStatusLabel(record?.status ?? "pending")}
									</span>
								</div>
								<p className="small">{step.detail}</p>
								{step.expectedFiles.length > 0 && (
									<p className="muted small">预计文件：{step.expectedFiles.join("、")}</p>
								)}
								{step.skills.length > 0 && <p className="muted small">技能：{step.skills.join("、")}</p>}
								{record?.changedFiles && record.changedFiles.length > 0 && (
									<p className="muted small">实际改动：{record.changedFiles.join("、")}</p>
								)}
								{record?.extraFiles && record.extraFiles.length > 0 && (
									<p className="muted small">额外文件：{record.extraFiles.join("、")}</p>
								)}
								{record?.error && <p className="form-error">{record.error}</p>}
								{canEdit && record?.replyEntryId && record.runs.at(-1)?.executor === "web" && (
									<StepReview
										session={session}
										conversation={conversation}
										entry={Number(record.replyEntryId)}
									/>
								)}
								{record?.replyEntryId && (
									<p className="muted small">
										本轮在左侧回复 #{record.replyEntryId}；可在其下查看实际差异或使用恢复入口。
									</p>
								)}
								{canEdit &&
									current &&
									plan.status !== "running" &&
									plan.status !== "completed" &&
									plan.status !== "stopped" &&
									record?.status !== "running" && (
										<div className="team-chat-controls">
											{record?.status === "failed" || record?.status === "skipped" ? (
												<button
													type="button"
													className="text-action"
													disabled={pending}
													onClick={() =>
														run(
															() =>
																writer!.retryStep(
																	{ planId: plan.id, stepId: step.id },
																	BACKGROUND_CONTEXT,
																),
															"已把步骤恢复为待执行。",
														)
													}
												>
													重试
												</button>
											) : record?.status === "pending" ? (
												<button
													type="button"
													className="text-action"
													disabled={pending}
													onClick={() =>
														run(
															() =>
																writer!.skipStep(
																	{ planId: plan.id, stepId: step.id },
																	BACKGROUND_CONTEXT,
																),
															"已跳过；后续步骤需要在确认后继续。",
														)
													}
												>
													跳过
												</button>
											) : null}
										</div>
									)}
							</li>
						);
					})}
				</ol>
			)}
			{editing.length === 0 && canEdit && (
				<div className="team-chat-plan-actions">
					{(plan.status === "candidate" || (current && plan.confirmedVersion !== plan.currentVersion)) && (
						<>
							<label className="field">
								<span className="label">执行模式</span>
								<select
									className="input"
									value={mode}
									disabled={pending}
									onChange={(event) => setMode(event.target.value as typeof mode)}
								>
									<option value="auto">自动：连续执行后续步骤</option>
									<option value="step">逐步：每步结束后等待确认</option>
									<option value="custom">自定义：只在标记步骤前确认</option>
								</select>
							</label>
							<button
								type="button"
								className="button primary"
								disabled={pending}
								onClick={() =>
									run(
										() =>
											writer!.confirmPlan(
												{ planId: plan.id, version: plan.currentVersion, mode },
												BACKGROUND_CONTEXT,
											),
										"已确认并设为项目当前计划；确认本身不会执行或写文件。",
									)
								}
							>
								{plan.status === "candidate" ? "确认并设为当前计划" : "确认当前版本"}
							</button>
						</>
					)}
					{current && (plan.status === "confirmed" || plan.status === "paused") && (
						<>
							{!failed && !firstPending && (
								<button
									type="button"
									className="button"
									disabled={pending}
									onClick={() => run(() => writer!.pausePlan({ planId: plan.id }, BACKGROUND_CONTEXT))}
								>
									暂停
								</button>
							)}
							<button
								type="button"
								className="button primary"
								disabled={
									pending ||
									Boolean(plan.currentStepId && plan.execution[plan.currentStepId]?.status === "running")
								}
								onClick={() =>
									run(async () => {
										const result = await writer!.startNext(
											{ planId: plan.id, revision: plan.revision ?? 0 },
											BACKGROUND_CONTEXT,
										);
										if (result.completed) setStopArmed(false);
									})
								}
							>
								{plan.status === "paused" ? "确认继续下一步" : "开始执行"}
							</button>
						</>
					)}
					{current && plan.status === "running" && (
						<>
							<button
								type="button"
								className="button"
								disabled={pending}
								onClick={() =>
									run(
										() => writer!.pausePlan({ planId: plan.id }, BACKGROUND_CONTEXT),
										"已暂停派发新步骤；当前工具仍会完成并记录。",
									)
								}
							>
								暂停
							</button>
							<button
								type="button"
								className="text-action"
								disabled={pending}
								onClick={() =>
									run(
										() => writer!.recoverStep({ planId: plan.id }, BACKGROUND_CONTEXT),
										"已核对并将无活动任务的步骤标记为中断；计划暂停，等待重试或停止。",
									)
								}
							>
								核对磁盘后标记中断
							</button>
						</>
					)}
					{current && ["confirmed", "running", "paused"].includes(plan.status) && (
						<button
							type="button"
							className="text-action danger"
							disabled={pending}
							onClick={() => {
								if (!stopArmed) {
									setStopArmed(true);
									return;
								}
								setStopArmed(false);
								run(
									() => writer!.stopPlan({ planId: plan.id }, BACKGROUND_CONTEXT),
									"已停止当前计划并释放项目计划占用；不会撤销已写文件。",
								);
							}}
						>
							{stopArmed ? "再次点击确认停止" : "停止计划"}
						</button>
					)}
				</div>
			)}
			{editing.length === 0 && (
				<details className="team-chat-details">
					<summary>技能推荐与选用</summary>
					<div className="team-chat-panel-section">
						<button
							type="button"
							className="button"
							disabled={pending || !canEdit}
							onClick={() => {
								if (!writer) return;
								setPending(true);
								setError("");
								setNotice("");
								void writer
									.recommendSkills({ planId: plan.id }, BACKGROUND_CONTEXT)
									.then(({ recommendations }) => {
										setSelectedRecommendations(recommendations.map((entry) => entry.name));
										setNotice(
											recommendations.length
												? "已按真实技能目录校验推荐。可选用或跳过。"
												: "没有匹配的已加载技能；可换关键词或跳过。",
										);
									})
									.catch((reason: unknown) => setError(errorText(reason)))
									.finally(() => setPending(false));
							}}
						>
							推荐技能
						</button>
						{plan.recommendationVersion === plan.currentVersion && !recommendations.length && (
							<>
								<input
									className="input"
									value={keywords}
									placeholder="输入技能搜索关键词"
									onChange={(e) => setKeywords(e.target.value)}
								/>
								{keywords.trim() && (
									<a
										href={
											"https://github.com/search?type=repositories&q=" +
											encodeURIComponent(`${keywords} agent skill`)
										}
										target="_blank"
										rel="noreferrer"
									>
										在 GitHub 搜索技能
									</a>
								)}
							</>
						)}
						{recommendations.map((recommendation) => (
							<div key={recommendation.name} className="team-chat-rec-row">
								<label className="team-chat-check">
									<input
										type="checkbox"
										checked={selectedRecommendations.includes(recommendation.name)}
										onChange={(event) =>
											setSelectedRecommendations(
												event.target.checked
													? [...selectedRecommendations, recommendation.name]
													: selectedRecommendations.filter((name) => name !== recommendation.name),
											)
										}
									/>
									<span>
										<strong>{recommendation.name}</strong> ·{" "}
										{recommendation.source === "project" ? "项目技能" : "用户级技能"}
									</span>
								</label>
								<details>
									<summary>查看说明、来源和理由</summary>
									<p className="small">{recommendation.description}</p>
									<p className="muted small">理由：{recommendation.reason}</p>
									{recommendation.steps.length > 0 && (
										<p className="muted small">适用：{recommendation.steps.join("；")}</p>
									)}
								</details>
							</div>
						))}
						{recommendations.length > 0 && canEdit && !isReadOnly && (
							<div className="team-chat-controls">
								<select
									className="input"
									aria-label="技能应用到的步骤"
									value={recommendationStep || firstPending?.id || ""}
									onChange={(event) => setRecommendationStep(event.target.value)}
								>
									{steps.map((step, index) => (
										<option key={step.id} value={step.id}>
											第 {index + 1} 步：{step.title}
										</option>
									))}
								</select>
								<button
									type="button"
									className="button"
									disabled={pending || !selectedRecommendations.length}
									onClick={onApplyRecommendations}
								>
									将所选技能加入步骤
								</button>
								<button type="button" className="text-action" onClick={() => setSelectedRecommendations([])}>
									跳过推荐
								</button>
							</div>
						)}
					</div>
				</details>
			)}
			<details className="team-chat-details">
				<summary>版本记录（{plan.versions.length}）</summary>
				<ul className="team-chat-history-list">
					{plan.versions.toReversed().map((entry) => (
						<li key={entry.version}>
							<div>
								<strong>v{entry.version}</strong> · {entry.author} ·{" "}
								{new Date(entry.createdAt).toLocaleString()}
								<div className="muted small">{entry.summary}</div>
								<details>
									<summary>对比当前版本</summary>
									{entry.steps.map((step, i) => (
										<p key={step.id}>
											{i + 1}. {step.title} · {step.detail} →{" "}
											{steps.find((s) => s.id === step.id)?.detail ?? "已移除"}
										</p>
									))}
									{steps
										.filter((s) => !entry.steps.some((old) => old.id === s.id))
										.map((s) => (
											<p key={s.id}>新增 · {s.title}</p>
										))}
								</details>
							</div>
							{canEdit && (
								<button
									type="button"
									className="text-action"
									disabled={pending}
									onClick={() => {
										if (!writer) return;
										setPending(true);
										setError("");
										setNotice("");
										void writer
											.restoreVersion({ planId: plan.id, version: entry.version }, BACKGROUND_CONTEXT)
											.then(({ planId }) => onRestored(planId))
											.catch((reason: unknown) => setError(errorText(reason)))
											.finally(() => setPending(false));
									}}
								>
									恢复为新草稿
								</button>
							)}
						</li>
					))}
				</ul>
			</details>
			{failed && canEdit && !isReadOnly && plan.status !== "running" && (
				<p className="muted small">失败或跳过的步骤可单独重试；跳过不会标记为成功。</p>
			)}
		</section>
	);
}

function stepStatusLabel(status: string): string {
	return (
		{
			pending: "待执行",
			running: "执行中",
			done: "已完成",
			failed: "失败",
			skipped: "已跳过",
		}[status] ?? status
	);
}
