// 真实链路演示：真实的 @earendil-works/pi-agent-core Agent + 真实 pi-ai provider（HTTP/SSE/tool calling）
// → instrumentAgent() 采集 → 打印 5 层 span 树。
//
// 默认走本进程内的 OpenAI 兼容 mock（不发外网、不需要密钥）；配置 REAL_LLM_* 时走真实模型接入点。
// 加 --verify 时同时真实上报 CLS，并用 SearchLog 按 traceID 回查（需要 AGENTOBS_ENDPOINT/TOPIC_ID/SECRET_*，兼容 CLS_*）。
//
//   npm run demo:agent-core
//   REAL_LLM_BASE_URL=... REAL_LLM_MODEL=... REAL_LLM_API_KEY=... npm run demo:agent-core
//   npm run demo:agent-core -- --verify
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { type Model, Type } from "@earendil-works/pi-ai";
import { instrumentAgent } from "../../dist/agent-core.js";
import { type CLSSpan, MemoryExporter, resolveConfig, type SpanExporter, sharedExporter } from "../../dist/index.js";
import { MockLLM } from "../e2e/mock-server.ts";
import { renderTrees } from "../e2e/tree.ts";
import { ClsApi, ClsApiError, regionFromEndpoint } from "./cls-api.ts";

const argv = new Set(process.argv.slice(2));
const wantVerify = argv.has("--verify");
const wantUpload = wantVerify || argv.has("--upload");
const root = path.resolve(import.meta.dirname, "../..");
const sandbox = path.join(root, ".tmp", "agent-core-demo", "sandbox");

// ── 1. 准备沙箱：真实工具读写真实文件 ──────────────────────────────────────────
fs.rmSync(sandbox, { recursive: true, force: true });
fs.mkdirSync(sandbox, { recursive: true });
fs.writeFileSync(path.join(sandbox, "notes.md"), "# 发布计划\n\n- 灰度 10%\n- 观察 2 小时\n- 全量\n");

// ── 2. 选接入点：默认本地 mock，REAL_LLM_* 齐全时走真实模型 ─────────────────────
const realBaseUrl = process.env.REAL_LLM_BASE_URL?.trim();
const realModel = process.env.REAL_LLM_MODEL?.trim();
const realApiKey = process.env.REAL_LLM_API_KEY?.trim();
const useReal = Boolean(realBaseUrl && realModel);
if (useReal && !realApiKey) {
	console.error("REAL_LLM_BASE_URL / REAL_LLM_MODEL 已设置，但缺少 REAL_LLM_API_KEY");
	process.exit(2);
}

let mock: MockLLM | undefined;
if (!useReal) {
	mock = new MockLLM();
	await mock.start();
	// 脚本化两轮：先要求调 read_file，再给出最终答复
	mock.script(
		{ kind: "tools", calls: [{ id: "call_1", name: "read_file", args: { path: "notes.md" } }] },
		{ kind: "text", text: "发布计划是：灰度 10% → 观察 2 小时 → 全量。" },
	);
}

const baseUrl = (useReal ? realBaseUrl! : mock!.url).replace(/\/+$/, "");
const modelId = useReal ? realModel! : "mock-gpt";
const apiKey = useReal ? realApiKey! : "sk-mock";

const model: Model<"openai-completions"> = {
	id: modelId,
	name: modelId,
	api: "openai-completions",
	provider: useReal ? "real" : "mock",
	baseUrl,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: false,
	contextWindow: 128_000,
	maxTokens: 4096,
};

// ── 3. 真实工具：读沙箱内的文件（禁止越界）────────────────────────────────────
const baseAbs = path.resolve(sandbox) + path.sep;
const readFileTool: AgentTool = {
	name: "read_file",
	label: "Read File",
	description: "Read a UTF-8 text file from the sandbox directory",
	parameters: Type.Object({
		path: Type.String({ description: "relative path inside the sandbox" }),
	}),
	execute: async (_toolCallId: string, rawArgs: unknown) => {
		const params = (rawArgs ?? {}) as { path?: string };
		const rel = String(params.path ?? "").trim();
		if (!rel || rel.includes("\0")) throw new Error("invalid path");
		const abs = path.resolve(sandbox, rel);
		if (!abs.startsWith(baseAbs)) throw new Error(`path escapes sandbox: ${rel}`);
		if (!fs.existsSync(abs)) throw new Error(`file not found: ${rel}`);
		return { content: [{ type: "text", text: fs.readFileSync(abs, "utf8") }] };
	},
};

// ── 4. 组装 Agent 并挂载可观测 ────────────────────────────────────────────────
const streamFn: StreamFn = (m, context, options) => streamSimple(m, context, { ...options, apiKey });
const agent = new Agent({
	initialState: {
		systemPrompt: "You are a concise assistant. Use read_file when you need file content.",
		model,
		tools: [readFileTool],
	},
	streamFn,
});

const memory = new MemoryExporter();
const clsConfig = resolveConfig({});
let cls: SpanExporter | undefined;
if (wantUpload) {
	cls = sharedExporter(clsConfig);
	console.log(`CLS 上报：exporter=${clsConfig.exporter} topic=${clsConfig.topicId || "(未配置)"}`);
	if (clsConfig.exporter === "none") console.log("  注意：CLS 配置不完整，span 会被丢弃，回查不会命中");
}
const exporter: SpanExporter = {
	export: (span) => {
		memory.export(span);
		cls?.export(span);
	},
	flush: async () => {
		await cls?.flush();
	},
	shutdown: async () => {
		await cls?.shutdown();
	},
};
const obs = instrumentAgent(agent, { spanExporter: exporter, serviceName: "agent-core-demo" });

const prompt = process.env.DEMO_PROMPT?.trim() || "用 read_file 读取 notes.md，然后用一句话总结发布计划。";
console.log(`━━━━ 运行 ━━━━`);
console.log(`  模型     : ${modelId}`);
console.log(`  接入点   : ${baseUrl}${useReal ? "" : "（本地 mock）"}`);
console.log(`  工具     : read_file  sandbox=${path.relative(root, sandbox)}`);
console.log(`  prompt   : ${prompt}`);

const started = Date.now();
await agent.prompt(prompt);
await agent.waitForIdle();
const elapsed = Date.now() - started;
await obs.flush();

// ── 5. 打印 span 树 + 结构自检 ───────────────────────────────────────────────
const spans = memory.spans;
const of = (kind: CLSSpan["spanKind"]) => spans.filter((s) => s.spanKind === kind);
const entry = of("entry")[0];
const agentSpan = of("agent")[0];

const traceIds = [...new Set(spans.map((s) => s.traceID))];
console.log(`\n━━━━ span 树（${elapsed}ms，HTTP ${mock ? mock.requests.length : "真实模型"} 次）━━━━`);
console.log(renderTrees(spans));

const problems: string[] = [];
if (!entry) problems.push("缺 entry span");
if (!agentSpan) problems.push("缺 agent span");
if (of("chat").length === 0) problems.push("缺 chat span");
if (of("step").length === 0) problems.push("缺 step span");
if (agentSpan && entry && agentSpan.parentSpanID !== entry.spanID) problems.push("agent 没有挂在 entry 下");
const tool = of("tool")[0];
if (agentSpan && of("step")[0] && tool && tool.parentSpanID !== of("step")[0].spanID) problems.push("tool 没有挂在 step 下");
if (agentSpan && agentSpan.attribute["gen_ai.agent.type"] !== "pi-agent-core") problems.push("gen_ai.agent.type 不是 pi-agent-core");

console.log(`\n  traceID  : ${traceIds.join(", ")}`);
if (wantUpload) console.log(`  CLS 检索 : traceID:"${traceIds[0] ?? ""}"`);
console.log(
	`  统计     : entry=${of("entry").length} agent=${of("agent").length} step=${of("step").length} chat=${of("chat").length} tool=${of("tool").length}`,
);
console.log(`  结论     : ${problems.length === 0 ? "结构 OK" : `异常 → ${problems.join("；")}`}`);

// ── 6. 可选：真实 CLS 回查 ───────────────────────────────────────────────────
/** AGENTOBS_* 优先，CLS_* 兼容 */
function pick(primary: string, legacy: string): string | undefined {
	return process.env[primary]?.trim() || process.env[legacy]?.trim() || undefined;
}

async function verifyInCls(sent: CLSSpan[]): Promise<void> {
	// AGENTOBS_* 优先，CLS_* 兼容（CLS_TOKEN 走云 API 回查）
	const endpoint = pick("AGENTOBS_ENDPOINT", "CLS_ENDPOINT");
	const topicId = pick("AGENTOBS_TOPIC_ID", "CLS_TOPIC_ID");
	const secretId = pick("AGENTOBS_SECRET_ID", "CLS_SECRET_ID");
	const secretKey = pick("AGENTOBS_SECRET_KEY", "CLS_SECRET_KEY");
	if (!endpoint || !topicId || !secretId || !secretKey) {
		console.log("\n  --verify 跳过：需要 AGENTOBS_ENDPOINT / AGENTOBS_TOPIC_ID / AGENTOBS_SECRET_ID / AGENTOBS_SECRET_KEY（兼容 CLS_*）");
		return;
	}
	const region = regionFromEndpoint(endpoint);
	if (!region) {
		console.log(`\n  --verify 跳过：无法从 endpoint 推导地域（${endpoint}）`);
		return;
	}
	const traceId = sent.find((s) => s.spanKind === "entry")?.traceID;
	if (!traceId) return;

	const api = new ClsApi({ secretId, secretKey, region });
	const from = Date.now() - 5 * 60_000;
	const to = Date.now() + 60_000;
	const deadline = Date.now() + 30_000;
	let rows: Array<Record<string, string>> = [];
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			rows = await api.search(topicId, `traceID:"${traceId}"`, from, to);
			if (rows.length >= sent.length) break;
		} catch (err) {
			lastError = err;
			break;
		}
		await new Promise((r) => setTimeout(r, 2000));
	}
	console.log(`\n━━━━ CLS 回查 ━━━━ traceID=${traceId}`);
	if (lastError) {
		const msg = lastError instanceof ClsApiError ? `${lastError.code}: ${lastError.message}` : String(lastError);
		console.log(`  检索失败：${msg}`);
		console.log("  提示：日志主题需开启全文索引或 traceID 键值索引");
		return;
	}
	const kinds = rows.map((r) => r.spanKind).filter(Boolean);
	console.log(`  期望 ${sent.length} 条，查到 ${rows.length} 条  种类=${JSON.stringify(kinds)}`);
	console.log(`  ${rows.length >= sent.length ? "回查通过" : "未查全（CLS 入库有秒级延迟，可稍后重跑 --verify）"}`);
}

if (wantVerify) await verifyInCls(spans);
await obs.shutdown();
if (mock) await mock.stop();
process.exit(problems.length === 0 ? 0 : 1);
