// Add an owner-defined OpenAI-compatible model service without ever returning its API key to a client.
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Resources } from "./resources.ts";

export type ModelServiceInput = {
	providerId: string;
	displayName: string;
	baseUrl: string;
	apiKey: string;
	modelId: string;
	modelName?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function atomicWrite(path: string, content: string): Promise<void> {
	const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
	await rename(temporary, path);
}

/** Save the service config and credential, then verify the reloaded catalog contains the requested model. */
export async function addModelService(resources: Resources, input: ModelServiceInput): Promise<void> {
	const providerId = input.providerId.trim();
	const displayName = input.displayName.trim();
	const baseUrl = input.baseUrl.trim();
	const apiKey = input.apiKey.trim();
	const modelId = input.modelId.trim();
	const modelName = input.modelName?.trim() || modelId;
	if (!/^[a-z][a-z0-9_-]{1,39}$/.test(providerId))
		throw new Error("服务标识需为 2–40 位小写字母、数字、- 或 _，并以字母开头");
	if (!displayName) throw new Error("请输入服务名称");
	if (!apiKey) throw new Error("请输入 API Key");
	if (!modelId) throw new Error("请输入模型 ID");
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(baseUrl);
	} catch {
		throw new Error("Base URL 不是有效地址");
	}
	if (!["http:", "https:"].includes(parsedUrl.protocol)) throw new Error("Base URL 只支持 http 或 https");
	if (resources.models.getProvider(providerId)) throw new Error("模型服务标识已存在，请换一个标识");
	if (resources.models.getModel(providerId, modelId)) throw new Error("该服务下已存在同名模型");
	const modelsPath = join(resources.directory, "models.json");
	let previousModels: string | undefined;
	let document: Record<string, unknown> = { providers: {} };
	try {
		previousModels = await readFile(modelsPath, "utf8");
		const parsed: unknown = JSON.parse(previousModels);
		if (!isRecord(parsed)) throw new Error("models.json 顶层必须是对象");
		const providers = parsed.providers ?? {};
		if (!isRecord(providers)) throw new Error("models.json 的 providers 必须是对象");
		document = { ...parsed, providers };
	} catch (error) {
		if (!(isRecord(error) && error.code === "ENOENT"))
			throw new Error(`现有 models.json 无法修改：${error instanceof Error ? error.message : String(error)}`);
	}
	const providers = document.providers as Record<string, unknown>;
	const next = {
		...document,
		providers: {
			...providers,
			[providerId]: {
				name: displayName,
				baseUrl,
				api: "openai-completions",
				models: [{ id: modelId, name: modelName }],
			},
		},
	};
	await resources.credentials.modify(providerId, async () => ({ type: "api_key", key: apiKey }));
	try {
		await atomicWrite(modelsPath, JSON.stringify(next, null, 2));
		await resources.reload();
		if (!resources.models.getModel(providerId, modelId)) throw new Error("刷新模型目录后找不到新增模型");
		const error = resources.resourceErrors.find((entry) => entry.resource === "models");
		if (error) throw new Error(error.message);
	} catch (error) {
		if (previousModels === undefined) await rm(modelsPath, { force: true });
		else await atomicWrite(modelsPath, previousModels);
		try {
			await resources.credentials.delete(providerId);
			await resources.reload();
		} catch (rollbackError) {
			throw new Error(
				`${error instanceof Error ? error.message : String(error)}；回滚模型服务配置时失败：${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
			);
		}
		throw error;
	}
}
