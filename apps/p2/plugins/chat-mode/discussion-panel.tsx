// Team chat is a separate panel; only its explicitly selected messages can leave it.
import { BACKGROUND_CONTEXT, plainReferences } from "@p2/app/v1";
import {
	CheckIcon,
	closePanel,
	errorText,
	SidePanel,
	useComposerState,
	useObject,
	useReadable,
	useStatus,
	useWide,
} from "@p2/app/v1/web";
import { type FormEvent, useLayoutEffect, useRef, useState } from "react";
import { mentionPattern, mentionToken } from "./contract.ts";
import { Discussion, type DiscussionMessage, POST_LIMIT, SELECTION_LIMIT } from "./discussion-contract.ts";

const messageKey = ({ entry, index }: DiscussionMessage) => `${entry}:${index}`;
const timeLabel = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export function DiscussionPanel({
	session,
	conversation,
	name,
}: {
	session: string;
	conversation: number;
	name: string;
}) {
	const discussion = useObject(Discussion, { session, conversation });
	const status = useStatus(discussion);
	const latest = useReadable(discussion?.latest);
	const ownId = useReadable(discussion?.ownId);
	const { stageDraft, focus } = useComposerState();
	const wide = useWide();
	const [text, setText] = useState("");
	const [selecting, setSelecting] = useState(false);
	const [asking, setAsking] = useState(false);
	const [chosen, setChosen] = useState<DiscussionMessage[]>([]);
	const [replyTo, setReplyTo] = useState<DiscussionMessage>();
	const [older, setOlder] = useState<{ messages: DiscussionMessage[]; more: boolean }>();
	const [pending, setPending] = useState(false);
	const [loading, setLoading] = useState(false);
	const [notice, setNotice] = useState("");
	const [error, setError] = useState("");
	const scroller = useRef<HTMLDivElement>(null);
	const follow = useRef(true);
	const savedScroll = useRef<number>(undefined);
	const requestId = useRef<string>(undefined);
	const writer = status === "live" && discussion?.variant === "participant" ? discussion : undefined;
	const rows = [
		...new Map(
			[...(older?.messages ?? []), ...(latest?.messages ?? [])].map((row) => [messageKey(row), row]),
		).values(),
	];
	const newest = latest?.messages.at(-1);
	// biome-ignore lint/correctness/useExhaustiveDependencies: restore scroll after React commits the newly arrived rows.
	useLayoutEffect(() => {
		const list = scroller.current;
		if (!list) return;
		if (savedScroll.current !== undefined) {
			list.scrollTop = list.scrollHeight - savedScroll.current;
			savedScroll.current = undefined;
		} else if (follow.current) {
			list.scrollTop = list.scrollHeight;
		}
	}, [older, newest]);

	const clearSelection = () => {
		setSelecting(false);
		setAsking(false);
		setChosen([]);
	};
	const send = async (event: FormEvent) => {
		event.preventDefault();
		if (!writer || pending) return;
		const question = text.replace(mentionPattern(name), "").trim();
		if (!(asking ? question : text.trim()) || (asking && !chosen.length)) return;
		setPending(true);
		setError("");
		setNotice("");
		requestId.current ??= crypto.randomUUID();
		try {
			if (asking) {
				await writer.ask(
					{
						text: question,
						requestId: requestId.current,
						selected: chosen.map(({ entry, index }) => ({ entry, index })),
					},
					BACKGROUND_CONTEXT,
				);
			} else {
				await writer.post(
					{
						text,
						requestId: requestId.current,
						...(replyTo ? { replyTo: { entry: replyTo.entry, index: replyTo.index } } : {}),
					},
					BACKGROUND_CONTEXT,
				);
			}
			requestId.current = undefined;
			setText("");
			setReplyTo(undefined);
			clearSelection();
			follow.current = true;
			const list = scroller.current;
			if (list) list.scrollTop = list.scrollHeight;
		} catch (reason) {
			setError(errorText(reason));
		} finally {
			setPending(false);
		}
	};
	const loadEarlier = async () => {
		const first = rows[0];
		if (!discussion || !first || loading) return;
		setLoading(true);
		try {
			const page = await discussion.page({ before: first.entry }, BACKGROUND_CONTEXT);
			const list = scroller.current;
			if (list) savedScroll.current = list.scrollHeight - list.scrollTop;
			setOlder({ messages: [...page.messages, ...(older?.messages ?? [])], more: page.more });
		} catch (reason) {
			setError(errorText(reason));
		} finally {
			setLoading(false);
		}
	};
	const stage = () => {
		const ordered = chosen.toSorted((a, b) => a.entry - b.entry || a.index - b.index);
		const text = ordered
			.map(
				(row) => `> ${row.author.name.replace(/\s+/g, " ")}：${plainReferences(row.text).replaceAll("\n", "\n> ")}`,
			)
			.join("\n\n");
		stageDraft(`组员讨论摘录\n\n${text}\n\n请处理：`);
		clearSelection();
		setNotice("已加入左侧草稿，编辑后可发送。");
		if (wide) focus();
		else closePanel();
	};
	return (
		<SidePanel title="组员聊天" className="team-chat" testId="team-chat" onClose={closePanel}>
			<div className="team-chat-layout">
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
					{(older?.more ?? latest?.more) && (
						<button
							type="button"
							className="text-action team-chat-more"
							disabled={loading}
							onClick={() => void loadEarlier()}
						>
							{loading ? "正在加载…" : "更早的消息"}
						</button>
					)}
					{rows.length === 0 && <p className="empty-note">{latest ? "还没有组员消息。" : "正在加载讨论…"}</p>}
					{rows.map((row) => {
						const key = messageKey(row);
						const selected = chosen.some((message) => messageKey(message) === key);
						const own = row.kind !== "answer" && row.author.id === ownId;
						return (
							<article
								key={key}
								className="team-chat-message"
								data-own={own || undefined}
								data-kind={row.kind}
								data-message={key}
							>
								<span className="team-chat-avatar" aria-hidden="true">
									{Array.from(row.author.name).slice(0, 2).join("").toUpperCase()}
								</span>
								<div className="team-chat-card">
									<header>
										<strong dir="auto">{row.author.name}</strong>
										{row.kind === "answer" && <span>智能体</span>}
										<time dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString()}>
											{timeLabel.format(row.at)}
										</time>
										{writer && !selecting && (
											<button
												type="button"
												className="team-chat-reply text-action"
												aria-label={`回复 ${row.author.name}`}
												disabled={pending}
												onClick={() => {
													requestId.current = undefined;
													setReplyTo(row);
												}}
											>
												回复
											</button>
										)}
									</header>
									{row.quote && (
										<button
											type="button"
											className="team-chat-quote"
											onClick={() => {
												scroller.current
													?.querySelector(`[data-message="${row.quote?.entry}:${row.quote?.index}"]`)
													?.scrollIntoView({ block: "nearest" });
											}}
										>
											{row.quote.name}：{row.quote.excerpt}
										</button>
									)}
									<p dir="auto">{row.text}</p>
								</div>
								{selecting && (
									<button
										type="button"
										className="team-chat-select"
										aria-pressed={selected}
										aria-label={`选择 ${row.author.name} 的消息`}
										disabled={pending || (!selected && chosen.length >= SELECTION_LIMIT)}
										onClick={() => {
											requestId.current = undefined;
											setChosen((current) =>
												selected
													? current.filter((message) => messageKey(message) !== key)
													: [...current, row],
											);
										}}
									>
										{selected && <CheckIcon />}
									</button>
								)}
							</article>
						);
					})}
				</div>
				{writer && (
					<form className="team-chat-compose" onSubmit={(event) => void send(event)}>
						{selecting && <p className="muted">{`已选 ${chosen.length} 条`}</p>}
						{asking && <p className="muted">Pi 只看到本次勾选的消息和你的问题。</p>}
						{!asking && replyTo && (
							<div className="team-chat-controls">
								<span>回复 {replyTo.author.name}</span>
								<button
									type="button"
									className="text-action"
									disabled={pending}
									onClick={() => {
										requestId.current = undefined;
										setReplyTo(undefined);
									}}
								>
									取消回复
								</button>
							</div>
						)}
						{(error || notice) && <output>{error || notice}</output>}
						<textarea
							className="input"
							rows={2}
							maxLength={POST_LIMIT}
							disabled={pending}
							aria-label={asking ? "向 Pi 提问" : "组员聊天输入"}
							placeholder={asking ? "输入要问 Pi 的问题…" : "输入组员消息…"}
							value={text}
							onChange={(event) => {
								requestId.current = undefined;
								const next = event.target.value;
								setText(next);
								if (mentionPattern(name).test(next)) {
									setSelecting(true);
									setAsking(true);
								}
							}}
						/>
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
								<button
									type="button"
									className="button"
									data-testid="team-stage"
									disabled={pending || !chosen.length}
									onClick={stage}
								>
									发送到左侧草稿
								</button>
							)}
							<button
								type="submit"
								className="button"
								disabled={
									pending ||
									!text.trim() ||
									(asking && (!chosen.length || !text.replace(mentionPattern(name), "").trim()))
								}
							>
								{pending ? (asking ? "Pi 正在回答…" : "正在发送…") : asking ? "请 Pi 回复" : "发送"}
							</button>
						</div>
					</form>
				)}
			</div>
		</SidePanel>
	);
}
