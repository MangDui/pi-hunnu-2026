// The right-hand team panel: named discussions, controlled memory and references, requirements, and plans.
import { BACKGROUND_CONTEXT, plainReferences } from "@p2/app/v1";
import {
	CheckIcon,
	closePanel,
	errorText,
	Sheet,
	SidePanel,
	useComposerState,
	useObject,
	useReadable,
	useStatus,
	useWide,
} from "@p2/app/v1/web";
import { type FormEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Chat } from "../chat/contract.ts";
import { ModelServices, Models } from "../models/contract.ts";
import { mentionPattern, mentionToken } from "./contract.ts";
import {
	type DiscussionReference,
	Discussions,
	type DiscussionView,
	REFERENCE_LIMIT,
	SELECTION_LIMIT,
} from "./discussion-contract.ts";
import { PlanPanel } from "./plan-panel.tsx";
import { RequirementPanel } from "./requirements.tsx";
import { FileReferences } from "./review.tsx";
import "./style.css";

const timeLabel = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const messageTime = (at: number) => timeLabel.format(at);
type Tab = "chat" | "requirements" | "plan";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entryText(entry: unknown): string {
	if (!isRecord(entry)) return "";
	const data = entry.data;
	if (isRecord(data) && typeof data.text === "string" && data.text.trim()) return data.text.trim();
	if (!Array.isArray(entry.model)) return "";
	return entry.model
		.flatMap((message) => {
			if (!isRecord(message)) return [];
			if (message.role === "user" && typeof message.content === "string") return [message.content];
			if (!Array.isArray(message.content)) return [];
			return message.content.flatMap((part) => {
				if (!isRecord(part)) return [];
				if (part.type === "text" && typeof part.text === "string") return [part.text];
				if (part.type === "toolCall") return [`${String(part.name)} ${JSON.stringify(part.arguments ?? {})}`];
				return [];
			});
		})
		.join("\n")
		.trim();
}

function DiscussionChat({
	session,
	conversation,
	discussion,
	ownId,
	name,
	canWrite,
	onPost,
	onAsk,
	onAddReference,
	onRemoveReference,
	onRemoveMemory,
	onClearMemory,
	onCreateRequirement,
}: {
	session: string;
	conversation: number;
	discussion: DiscussionView["discussions"][number];
	ownId: string;
	name: string;
	canWrite: boolean;
	onPost: (text: string, replyToId?: string) => Promise<void>;
	onAsk: (text: string, selected: string[], referenceIds: string[], useMemory: boolean) => Promise<void>;
	onAddReference: (
		input:
			| { kind: "file"; path: string }
			| { kind: "dev-reply" | "diff" | "test-result"; label: string; text: string },
	) => Promise<void>;
	onRemoveReference: (referenceId: string) => Promise<void>;
	onRemoveMemory: (memoryId: string) => Promise<void>;
	onClearMemory: () => Promise<void>;
	onCreateRequirement: (messageIds: string[]) => Promise<void>;
}) {
	const { stageDraft, focus } = useComposerState();
	const wide = useWide();
	const chat = useObject(Chat, session ? { session, conversation } : undefined);
	const view = useReadable(chat?.view);
	const [text, setText] = useState("");
	const [selecting, setSelecting] = useState(false);
	const [asking, setAsking] = useState(false);
	const [chosen, setChosen] = useState<string[]>([]);
	const [replyTo, setReplyTo] = useState<string>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [filePath, setFilePath] = useState("");
	const [useMemory, setUseMemory] = useState(true);
	const [clearing, setClearing] = useState(false);
	const [refKind, setRefKind] = useState<"dev-reply" | "diff" | "test-result">("dev-reply");
	const [refOpen, setRefOpen] = useState(false);
	const scroller = useRef<HTMLDivElement>(null);
	const follow = useRef(true);
	const [excluded, setExcluded] = useState<string[]>([]);
	const rows = discussion.messages;
	const newest = rows.at(-1);
	const byId = new Map(rows.map((row) => [row.id, row]));
	// biome-ignore lint/correctness/useExhaustiveDependencies: follow newly committed rows.
	useLayoutEffect(() => {
		const list = scroller.current;
		if (list && follow.current) list.scrollTop = list.scrollHeight;
	}, [newest?.seq, rows.length]);
	const clearSelection = () => {
		setSelecting(false);
		setAsking(false);
		setChosen([]);
	};
	const send = async (event: FormEvent) => {
		event.preventDefault();
		if (pending) return;
		const question = text.replace(mentionPattern(name), "").trim();
		if (!(asking ? question : text.trim())) return;
		setPending(true);
		setError("");
		setNotice("");
		try {
			if (asking)
				await onAsk(
					question,
					chosen,
					discussion.references.filter((r) => !excluded.includes(r.id)).map((entry) => entry.id),
					useMemory,
				);
			else await onPost(text, replyTo);
			setText("");
			setReplyTo(undefined);
			clearSelection();
			follow.current = true;
		} catch (reason) {
			setError(errorText(reason));
		} finally {
			setPending(false);
		}
	};
	const stage = () => {
		const ordered = rows.filter((row) => chosen.includes(row.id)).toSorted((a, b) => a.seq - b.seq);
		const quoted = ordered
			.map(
				(row) => `> ${row.author.name.replace(/\s+/g, " ")}：${plainReferences(row.text).replaceAll("\n", "\n> ")}`,
			)
			.join("\n\n");
		stageDraft(`组员讨论摘录\n\n${quoted}\n\n请处理：`);
		clearSelection();
		setNotice("已加入左侧草稿，编辑后可发送。");
		if (wide) focus();
		else closePanel();
	};
	const stageRequirement = async () => {
		if (!chosen.length) return;
		setPending(true);
		setError("");
		try {
			await onCreateRequirement(chosen);
			clearSelection();
			setNotice("已生成可编辑的需求草稿。");
		} catch (reason) {
			setError(errorText(reason));
		} finally {
			setPending(false);
		}
	};
	const transcriptEntries =
		isRecord(view) && Array.isArray(view.entries)
			? view.entries
					.map((entry) => ({
						id: isRecord(entry) && typeof entry.id === "number" ? entry.id : 0,
						text: entryText(entry),
					}))
					.filter((entry) => entry.text)
					.slice(-12)
			: [];
	return (
		<div className="team-chat-chat">
			<div
				className="team-chat-messages"
				role="log"
				aria-label="组员聊天消息"
				ref={scroller}
				onScroll={(event) => {
					const list = event.currentTarget;
					follow.current = list.scrollHeight - list.clientHeight - list.scrollTop < 48;
				}}
			>
				{rows.length === 0 && <p className="empty-note">还没有组员消息。普通讨论不调用模型。</p>}
				{rows.map((row) => {
					const isChosen = chosen.includes(row.id);
					return (
						<article
							key={row.id}
							className="team-chat-message"
							data-own={row.kind !== "answer" && row.author.id === ownId ? "true" : undefined}
							data-kind={row.kind}
							data-message={row.id}
						>
							<span className="team-chat-avatar" aria-hidden="true">
								{Array.from(row.author.name).slice(0, 2).join("").toUpperCase()}
							</span>
							<div className="team-chat-card">
								<header>
									<strong dir="auto">{row.author.name}</strong>
									{row.kind === "answer" && <span>讨论助手</span>}
									{row.kind === "question" && <span>问题</span>}
									<time dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString()}>
										{messageTime(row.at)}
									</time>
									{canWrite && !selecting && row.kind === "person" && (
										<button
											type="button"
											className="team-chat-reply text-action"
											disabled={pending}
											onClick={() => setReplyTo(row.id)}
										>
											回复
										</button>
									)}
								</header>
								{row.replyTo && (
									<button
										type="button"
										className="team-chat-quote"
										onClick={() =>
											scroller.current
												?.querySelector(`[data-message="${row.replyTo?.id}"]`)
												?.scrollIntoView({ block: "nearest" })
										}
									>
										{row.replyTo.authorName}：{row.replyTo.excerpt}
									</button>
								)}
								<p dir="auto">{row.text}</p>
								{row.model && (
									<p className="team-chat-meta muted small">
										模型：{row.model.provider}/{row.model.modelId}
									</p>
								)}
								{row.selected && row.selected.length > 0 && (
									<p className="team-chat-meta muted small">显式引用 {row.selected.length} 条讨论消息</p>
								)}
								{row.referenceIds && row.referenceIds.length > 0 && (
									<p className="team-chat-meta muted small">附带 {row.referenceIds.length} 条引用材料</p>
								)}
							</div>
							{selecting && (
								<button
									type="button"
									className="team-chat-select"
									aria-pressed={isChosen}
									aria-label={`选择 ${row.author.name} 的消息`}
									disabled={pending || (!isChosen && chosen.length >= SELECTION_LIMIT)}
									onClick={() =>
										setChosen((current) =>
											isChosen ? current.filter((id) => id !== row.id) : [...current, row.id],
										)
									}
								>
									{isChosen && <CheckIcon />}
								</button>
							)}
						</article>
					);
				})}
			</div>
			{canWrite && (
				<form className="team-chat-compose" onSubmit={(event) => void send(event)}>
					{selecting && <p className="muted small">{`已选 ${chosen.length} 条`}</p>}
					{asking && <p className="muted small">Pi 只看到本次问题、勾选消息、显式引用和下方选择保留的记忆。</p>}
					{!asking && replyTo && (
						<div className="team-chat-controls">
							<span>回复所选消息</span>
							<button
								type="button"
								className="text-action"
								disabled={pending}
								onClick={() => setReplyTo(undefined)}
							>
								取消回复
							</button>
						</div>
					)}
					{(error || notice) && (
						<output className={error ? "form-error" : "form-notice"}>{error || notice}</output>
					)}
					<textarea
						className="input"
						rows={2}
						maxLength={4000}
						disabled={pending}
						aria-label={asking ? "向讨论助手提问" : "组员聊天输入"}
						placeholder={asking ? "输入要问讨论助手的问题…" : "输入组员消息…"}
						value={text}
						onChange={(event) => {
							const next = event.target.value;
							setText(next);
							if (mentionPattern(name).test(next)) {
								setSelecting(true);
								setAsking(true);
							}
						}}
					/>
					<label className="team-chat-check">
						<input
							type="checkbox"
							checked={useMemory}
							disabled={pending}
							onChange={(event) => setUseMemory(event.target.checked)}
						/>
						<span>本次携带保留的助手问答记忆（{discussion.memory.length}）</span>
					</label>
					<div className="team-chat-controls">
						<button
							type="button"
							className="button"
							data-testid="team-select"
							disabled={pending}
							onClick={() => {
								if (selecting) clearSelection();
								else setSelecting(true);
							}}
						>
							{selecting ? "取消多选" : "多选"}
						</button>
						{!asking && (
							<button
								type="button"
								className="button"
								data-testid="team-mention"
								disabled={pending}
								onClick={() => {
									setSelecting(true);
									setAsking(true);
								}}
							>
								{mentionToken(name)}
							</button>
						)}
						{selecting && (
							<>
								<button
									type="button"
									className="button"
									data-testid="team-stage"
									disabled={pending || !chosen.length}
									onClick={stage}
								>
									发送到左侧草稿
								</button>
								<button
									type="button"
									className="button"
									data-testid="team-requirement"
									disabled={pending || !chosen.length}
									onClick={() => void stageRequirement()}
								>
									整理需求
								</button>
							</>
						)}
						<button
							type="submit"
							className="button primary"
							disabled={pending || !text.trim() || (asking && !text.replace(mentionPattern(name), "").trim())}
						>
							{pending ? (asking ? "讨论助手正在回答…" : "正在发送…") : asking ? "请讨论助手回复" : "发送"}
						</button>
					</div>
				</form>
			)}
			<details className="team-chat-details team-chat-refs">
				<summary>显式引用（{discussion.references.length}）与开发记录</summary>
				<div className="team-chat-panel-section">
					{discussion.references.length === 0 && <p className="muted small">未引用文件或开发记录。</p>}
					{discussion.references.map((reference: DiscussionReference) => (
						<div key={reference.id} className="team-chat-ref-row">
							<span>
								{canWrite && (
									<input
										type="checkbox"
										aria-label={`本次引用 ${reference.label}`}
										checked={!excluded.includes(reference.id)}
										onChange={(event) =>
											setExcluded(
												event.target.checked
													? excluded.filter((id) => id !== reference.id)
													: [...excluded, reference.id],
											)
										}
									/>
								)}
								{reference.kind === "file"
									? "文件"
									: reference.kind === "dev-reply"
										? "开发回复"
										: reference.kind === "diff"
											? "差异"
											: "测试结果"}
								：{reference.label}
							</span>
							{canWrite && (
								<button
									type="button"
									className="text-action"
									disabled={pending}
									onClick={() => {
										setPending(true);
										setError("");
										void onRemoveReference(reference.id)
											.catch((reason) => setError(errorText(reason)))
											.finally(() => setPending(false));
									}}
								>
									移除
								</button>
							)}
						</div>
					))}
					{canWrite && (
						<>
							<div className="inline-form">
								<input
									className="input"
									placeholder="引用项目相对路径，例如 src/app.ts"
									value={filePath}
									maxLength={1000}
									aria-label="引用项目文件路径"
									onChange={(event) => setFilePath(event.target.value)}
								/>
								<button
									type="button"
									className="button"
									disabled={pending || !filePath.trim()}
									onClick={() => {
										setPending(true);
										setError("");
										void onAddReference({ kind: "file", path: filePath.trim() })
											.then(() => setFilePath(""))
											.catch((reason) => setError(errorText(reason)))
											.finally(() => setPending(false));
									}}
								>
									引用文件
								</button>
							</div>
							<div className="team-chat-controls">
								<select
									className="input"
									aria-label="引用类型"
									value={refKind}
									onChange={(event) => setRefKind(event.target.value as typeof refKind)}
								>
									<option value="dev-reply">开发回复</option>
									<option value="diff">选中的差异</option>
									<option value="test-result">测试结果</option>
								</select>
								<button type="button" className="button" onClick={() => setRefOpen((value) => !value)}>
									{refOpen ? "收起开发记录" : "从左侧开发记录选择"}
								</button>
							</div>
							{refOpen && refKind === "diff" ? (
								<FileReferences session={session} conversation={conversation} onAdd={onAddReference} />
							) : (
								refOpen && (
									<div className="team-chat-transcript-picker">
										{transcriptEntries.length === 0 && (
											<p className="muted small">左侧还没有可引用的记录。</p>
										)}
										{transcriptEntries.map((entry) => (
											<div key={entry.id} className="team-chat-ref-row">
												<span>
													#{entry.id} {entry.text.replace(/\s+/g, " ").slice(0, 110)}
												</span>
												<button
													type="button"
													className="text-action"
													disabled={pending}
													onClick={() => {
														setPending(true);
														setError("");
														void onAddReference({
															kind: refKind,
															label: `${refKind === "dev-reply" ? "开发回复" : refKind === "diff" ? "差异" : "测试结果"} #${entry.id}`,
															text: entry.text.slice(0, REFERENCE_LIMIT),
														})
															.catch((reason) => setError(errorText(reason)))
															.finally(() => setPending(false));
													}}
												>
													引用
												</button>
											</div>
										))}
									</div>
								)
							)}
						</>
					)}
				</div>
			</details>
			<details className="team-chat-details team-chat-memory">
				<summary>助手记忆（{discussion.memory.length}）</summary>
				<p className="muted small">移除一轮会同时移除之后可能引用它的问答记忆，聊天记录保留。</p>
				<div className="team-chat-panel-section">
					{discussion.memory.length === 0 && (
						<p className="muted small">没有保留的助手问答。清空不影响组员消息。</p>
					)}
					{discussion.memory.map((memory) => (
						<div key={memory.id} className="team-chat-memory-row">
							<div>
								<strong>问：</strong>
								{memory.question.slice(0, 160)}
								<br />
								<strong>答：</strong>
								{memory.answer.slice(0, 220)}
							</div>
							{canWrite && (
								<button
									type="button"
									className="text-action"
									disabled={pending}
									onClick={() => {
										setPending(true);
										setError("");
										void onRemoveMemory(memory.id)
											.catch((reason) => setError(errorText(reason)))
											.finally(() => setPending(false));
									}}
								>
									移除
								</button>
							)}
						</div>
					))}
					{canWrite && discussion.memory.length > 0 && (
						<button
							type="button"
							className="text-action danger"
							disabled={pending}
							onClick={() => {
								if (!clearing) {
									setClearing(true);
									return;
								}
								setClearing(false);
								setPending(true);
								setError("");
								void onClearMemory()
									.then(() => setNotice("已清空助手记忆；组员消息保留。"))
									.catch((reason) => setError(errorText(reason)))
									.finally(() => setPending(false));
							}}
						>
							{clearing ? "再次点击确认清空" : "清空助手记忆"}
						</button>
					)}
				</div>
			</details>
			{chosen.length > 0 && (
				<p className="muted small">
					已选 {chosen.length} 条：
					{chosen.map((id) => `#${byId.get(id)?.seq ?? "?"}`).join("、")}
				</p>
			)}
		</div>
	);
}

function AddServiceSheet({
	onClose,
	onAdded,
}: {
	onClose: () => void;
	onAdded: (provider: string, modelId: string) => Promise<void>;
}) {
	const service = useObject(ModelServices, {});
	const [providerId, setProviderId] = useState("");
	const [displayName, setDisplayName] = useState("");
	const [baseUrl, setBaseUrl] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [modelId, setModelId] = useState("");
	const [modelName, setModelName] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	if (!service || service.variant !== "owner") return null;
	return (
		<Sheet title="添加模型服务" onClose={onClose}>
			<form
				className="stack"
				onSubmit={(event) => {
					event.preventDefault();
					setPending(true);
					setError("");
					void service
						.add(
							{
								providerId,
								displayName,
								baseUrl,
								apiKey,
								modelId,
								...(modelName.trim() ? { modelName } : {}),
							},
							BACKGROUND_CONTEXT,
						)
						.then(async ({ provider, modelId: id }) => {
							await onAdded(provider, id);
							setApiKey("");
							onClose();
						})
						.catch((reason) => setError(errorText(reason)))
						.finally(() => setPending(false));
				}}
			>
				<p className="muted small">
					添加一个 OpenAI 兼容服务，或为同一提供方新建一个独立 API Key
					的服务别名。密钥只保存在服务端，不会进入消息、计划或日志。
				</p>
				<label className="field">
					<span className="label">服务名称</span>
					<input
						className="input"
						value={displayName}
						disabled={pending}
						onChange={(event) => setDisplayName(event.target.value)}
						placeholder="例如：工作 OpenAI"
					/>
				</label>
				<label className="field">
					<span className="label">服务标识（小写字母、数字、-、_）</span>
					<input
						className="input"
						value={providerId}
						disabled={pending}
						onChange={(event) => setProviderId(event.target.value)}
						placeholder="例如：openai-work"
					/>
				</label>
				<label className="field">
					<span className="label">Base URL</span>
					<input
						className="input"
						value={baseUrl}
						disabled={pending}
						onChange={(event) => setBaseUrl(event.target.value)}
						placeholder="https://api.example.com/v1"
					/>
				</label>
				<label className="field">
					<span className="label">API Key</span>
					<input
						className="input"
						type="password"
						autoComplete="off"
						value={apiKey}
						disabled={pending}
						onChange={(event) => setApiKey(event.target.value)}
					/>
				</label>
				<label className="field">
					<span className="label">模型 ID</span>
					<input
						className="input"
						value={modelId}
						disabled={pending}
						onChange={(event) => setModelId(event.target.value)}
					/>
				</label>
				<label className="field">
					<span className="label">显示名称（可选）</span>
					<input
						className="input"
						value={modelName}
						disabled={pending}
						onChange={(event) => setModelName(event.target.value)}
					/>
				</label>
				{error && <output className="form-error">{error}</output>}
				<div className="team-chat-controls">
					<button
						type="submit"
						className="button primary"
						disabled={
							pending ||
							!providerId.trim() ||
							!displayName.trim() ||
							!baseUrl.trim() ||
							!apiKey.trim() ||
							!modelId.trim()
						}
					>
						{pending ? "正在验证并保存…" : "添加并验证"}
					</button>
					<button type="button" className="button" disabled={pending} onClick={onClose}>
						取消
					</button>
				</div>
			</form>
		</Sheet>
	);
}

export function DiscussionPanel({
	session,
	conversation,
	name,
}: {
	session: string;
	conversation: number;
	name: string;
}) {
	const object = useObject(Discussions, session ? { session, conversation } : undefined);
	const status = useStatus(object);
	const snapshot = useReadable(object?.snapshot);
	const models = useObject(Models, object?.variant === "owner" ? {} : undefined);
	const modelList = useReadable(models?.models) ?? [];
	const [tab, setTab] = useState<Tab>("chat");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [nameDraft, setNameDraft] = useState("");
	const [serviceOpen, setServiceOpen] = useState(false);
	const [pendingModel, setPendingModel] = useState<
		{ kind: "follow" } | { kind: "selected" | "service"; provider: string; modelId: string }
	>();
	const creating = useRef(false);
	const activeId = snapshot?.activeDiscussionId;
	const active = snapshot?.discussions.find((entry) => entry.id === activeId) ?? snapshot?.discussions[0];
	const owner = object?.variant === "owner";
	const canWrite = object?.variant === "owner" || object?.variant === "participant";
	useEffect(() => {
		setNameDraft(active?.name ?? "");
	}, [active?.name]);
	useEffect(() => {
		if (!object || status !== "live" || !snapshot || snapshot.discussions.length > 0 || creating.current) return;
		if (object.variant !== "owner" && object.variant !== "participant") return;
		creating.current = true;
		void object
			.createDiscussion({ id: crypto.randomUUID(), name: "讨论 1" }, BACKGROUND_CONTEXT)
			.catch((reason) => setError(errorText(reason)))
			.finally(() => {
				creating.current = false;
			});
	}, [object, status, snapshot]);
	const writer = canWrite ? object : undefined;
	const ownerWriter = object?.variant === "owner" ? object : undefined;
	const activeValue = useMemo(() => {
		if (!active) return "follow";
		if (active.modelKind === "follow" || !active.modelProvider || !active.modelModelId) return "follow";
		return JSON.stringify([active.modelProvider, active.modelModelId, "selected"]);
	}, [active]);
	const modelOptions = useMemo(() => {
		const list = modelList.map((model) => ({
			value: JSON.stringify([model.provider, model.modelId, "selected"]),
			provider: model.provider,
			modelId: model.modelId,
			label: `${model.name} (${model.provider}/${model.modelId})`,
		}));
		if (
			active?.modelKind === "service" &&
			active.modelProvider &&
			active.modelModelId &&
			!list.some((option) => option.provider === active.modelProvider && option.modelId === active.modelModelId)
		)
			list.push({
				value: JSON.stringify([active.modelProvider, active.modelModelId, "selected"]),
				provider: active.modelProvider,
				modelId: active.modelModelId,
				label: `${active.modelProvider}/${active.modelModelId}`,
			});
		return list;
	}, [modelList, active]);
	const call = (action: () => Promise<unknown>, message?: string) => {
		setError("");
		setNotice("");
		return action()
			.then(() => {
				if (message) setNotice(message);
			})
			.catch((reason) => setError(errorText(reason)));
	};
	const createDiscussion = () => {
		if (!writer) return;
		const next = (snapshot?.discussions.length ?? 0) + 1;
		void call(() => writer.createDiscussion({ id: crypto.randomUUID(), name: `讨论 ${next}` }, BACKGROUND_CONTEXT));
	};
	const confirmModelSwitch = () => {
		if (!ownerWriter || !active || !pendingModel) return;
		const choice = pendingModel;
		setPendingModel(undefined);
		void call(async () => {
			if (choice.kind === "follow")
				await ownerWriter.setModel({ discussionId: active.id, kind: "follow" }, BACKGROUND_CONTEXT);
			else
				await ownerWriter.setModel(
					{
						discussionId: active.id,
						kind: choice.kind,
						provider: choice.provider,
						modelId: choice.modelId,
					},
					BACKGROUND_CONTEXT,
				);
		}, "讨论模型已切换；只影响之后的问题。");
	};
	return (
		<SidePanel title="组员聊天" className="team-chat" testId="team-chat" onClose={closePanel}>
			<div className="team-chat-layout">
				<div className="team-chat-header">
					<div className="team-chat-controls">
						<select
							className="input"
							aria-label="切换命名讨论"
							value={active?.id ?? ""}
							disabled={!writer || !snapshot?.discussions.length}
							onChange={(event) => {
								if (writer && event.target.value)
									void call(() => writer.selectDiscussion({ id: event.target.value }, BACKGROUND_CONTEXT));
							}}
						>
							{(snapshot?.discussions ?? []).map((entry) => (
								<option key={entry.id} value={entry.id}>
									{entry.name}
								</option>
							))}
						</select>
						{writer && (
							<button type="button" className="button" onClick={createDiscussion}>
								新讨论
							</button>
						)}
					</div>
					{writer && active && (
						<div className="team-chat-controls">
							<input
								className="input"
								aria-label="讨论名称"
								value={nameDraft}
								maxLength={80}
								onChange={(event) => setNameDraft(event.target.value)}
							/>
							<button
								type="button"
								className="button"
								disabled={!nameDraft.trim() || nameDraft.trim() === active.name}
								onClick={() =>
									void call(
										() =>
											writer.renameDiscussion({ id: active.id, name: nameDraft.trim() }, BACKGROUND_CONTEXT),
										"已重命名讨论。",
									)
								}
							>
								重命名
							</button>
						</div>
					)}
					<div className="team-chat-model-row">
						<span className="label">讨论助手模型</span>
						{ownerWriter && active ? (
							<select
								className="input"
								aria-label="讨论助手模型"
								value={activeValue}
								onChange={(event) => {
									const value = event.target.value;
									if (value === "follow") setPendingModel({ kind: "follow" });
									else {
										const parsed: unknown = JSON.parse(value);
										if (
											Array.isArray(parsed) &&
											typeof parsed[0] === "string" &&
											typeof parsed[1] === "string"
										)
											setPendingModel({
												kind: parsed[2] === "service" ? "service" : "selected",
												provider: parsed[0],
												modelId: parsed[1],
											});
									}
								}}
							>
								<option value="follow">跟随开发助手（默认）</option>
								{modelOptions.map((option) => (
									<option key={option.value} value={option.value}>
										{option.label}
									</option>
								))}
							</select>
						) : (
							<span className="muted small">
								{!active || active.modelKind === "follow"
									? "跟随开发助手"
									: `${active.modelProvider}/${active.modelModelId}`}
							</span>
						)}
						{owner && (
							<button type="button" className="text-action" onClick={() => setServiceOpen(true)}>
								添加模型服务
							</button>
						)}
						{modelList.length === 0 && owner && (
							<span className="muted small">没有可选模型？先登录提供方，或添加模型服务。</span>
						)}
					</div>
					{ownerWriter && active && (
						<button
							type="button"
							className="text-action"
							aria-pressed={active.projectRead}
							onClick={() =>
								void call(() =>
									ownerWriter.setProjectRead(
										{ discussionId: active.id, allowed: !active.projectRead },
										BACKGROUND_CONTEXT,
									),
								)
							}
						>
							{active.projectRead ? "撤销项目只读授权" : "授权本讨论只读项目"}
						</button>
					)}
					<div className="team-chat-tabs" role="tablist" aria-label="讨论面板页签">
						{(
							[
								["chat", "讨论"],
								["requirements", "需求"],
								["plan", "计划"],
							] as const
						).map(([id, label]) => (
							<button
								key={id}
								type="button"
								role="tab"
								aria-selected={tab === id}
								className="team-chat-tab"
								onClick={() => setTab(id)}
							>
								{label}
							</button>
						))}
					</div>
				</div>
				{error || notice ? (
					<output className={error ? "form-error team-chat-banner" : "form-notice team-chat-banner"}>
						{error || notice}
					</output>
				) : null}
				{status !== "live" && <p className="empty-note">正在加载讨论…</p>}
				{status === "live" && snapshot && tab === "chat" && active && (
					<DiscussionChat
						key={active.id}
						session={session}
						conversation={conversation}
						discussion={active}
						ownId={snapshot.ownId}
						name={name}
						canWrite={canWrite}
						onPost={async (text, replyToId) => {
							if (!writer) return;
							await writer.post(
								{
									discussionId: active.id,
									messageId: crypto.randomUUID(),
									text,
									...(replyToId ? { replyToId } : {}),
								},
								BACKGROUND_CONTEXT,
							);
						}}
						onAsk={async (text, selected, referenceIds, useMemory) => {
							if (!writer) return;
							await writer.ask(
								{
									discussionId: active.id,
									questionId: crypto.randomUUID(),
									text,
									selected,
									referenceIds,
									useMemory,
								},
								BACKGROUND_CONTEXT,
							);
						}}
						onAddReference={async (input) => {
							if (!writer) return;
							await writer.addReference(
								{ discussionId: active.id, referenceId: crypto.randomUUID(), input },
								BACKGROUND_CONTEXT,
							);
						}}
						onRemoveReference={async (referenceId) => {
							if (!writer) return;
							await writer.removeReference({ discussionId: active.id, referenceId }, BACKGROUND_CONTEXT);
						}}
						onRemoveMemory={async (memoryId) => {
							if (!writer) return;
							await writer.removeMemory({ discussionId: active.id, memoryId }, BACKGROUND_CONTEXT);
						}}
						onClearMemory={async () => {
							if (!writer) return;
							await writer.clearMemory({ discussionId: active.id }, BACKGROUND_CONTEXT);
						}}
						onCreateRequirement={async (messageIds) => {
							if (!writer) return;
							await writer.createRequirement(
								{ discussionId: active.id, requirementId: crypto.randomUUID(), messageIds },
								BACKGROUND_CONTEXT,
							);
							setTab("requirements");
						}}
					/>
				)}
				{status === "live" && snapshot && tab === "chat" && !active && (
					<p className="empty-note">当前没有讨论。{writer ? "点击「新讨论」开始。" : "等待成员创建讨论。"}</p>
				)}
				{status === "live" && snapshot && tab === "requirements" && (
					<div className="team-chat-scroll">
						<RequirementPanel
							requirements={snapshot.requirements}
							discussionId={active?.id ?? ""}
							canWrite={canWrite}
							onUpdate={async (requirement, fields) => {
								if (!writer) return;
								await writer.updateRequirement(
									{ requirementId: requirement.id, version: requirement.version, ...fields },
									BACKGROUND_CONTEXT,
								);
							}}
							onConfirm={async (requirement) => {
								if (!writer) return;
								await writer.confirmRequirement(
									{ requirementId: requirement.id, version: requirement.version },
									BACKGROUND_CONTEXT,
								);
							}}
						/>
					</div>
				)}
				{status === "live" && snapshot && tab === "plan" && (
					<div className="team-chat-scroll">
						<PlanPanel
							session={session}
							conversation={conversation}
							canEdit={owner}
							requirements={snapshot.requirements}
						/>
					</div>
				)}
			</div>
			{serviceOpen && (
				<AddServiceSheet
					onClose={() => setServiceOpen(false)}
					onAdded={async (provider, modelId) => {
						if (!ownerWriter || !active) return;
						setPendingModel({ kind: "service", provider, modelId });
					}}
				/>
			)}
			{pendingModel && active && (
				<Sheet title="切换讨论模型" onClose={() => setPendingModel(undefined)}>
					<div className="stack">
						<p>
							切换后将只携带当前讨论保留的 {active.memory.length} 条助手问答记忆，以及显式选中的消息和
							{active.references.length} 条引用材料；不会加入普通发言、其他讨论或完整开发历史。
						</p>
						<p className="muted small">
							密钥只由服务端按模型引用读取，不会传入对话内容。配置失败时不会静默改用其他模型。
						</p>
						<div className="team-chat-controls">
							<button type="button" className="button primary" onClick={confirmModelSwitch}>
								确认切换
							</button>
							<button type="button" className="button" onClick={() => setPendingModel(undefined)}>
								取消
							</button>
						</div>
					</div>
				</Sheet>
			)}
		</SidePanel>
	);
}
