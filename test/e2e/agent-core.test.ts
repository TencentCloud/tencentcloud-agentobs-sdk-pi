// 裸 @earendil-works/pi-agent-core 接入：真实 Agent + 脚本化 provider（不发网络请求），
// 断言 instrumentAgent(agent) 产出的 5 层 span 结构与 Pi 扩展版一致，并覆盖 tool / 并行 tool /
// blocked tool / provider 错误 / abort / continue / detach 这些 agent-core 特有的路径。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import { instrumentAgent } from "../../dist/agent-core.js";
import { MemoryExporter, type CLSSpan } from "../../dist/index.js";

const MODEL = {
	id: "mock-model",
	name: "Mock Model",
	api: "openai-completions",
	provider: "mock",
	baseUrl: "http://127.0.0.1:9",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as any;

function assistant(overrides: Record<string, unknown> = {}): any {
	return {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		api: "openai-completions",
		provider: "mock",
		model: "mock-model",
		usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

interface Reply {
	status?: number;
	headers?: Record<string, string>;
	message: any;
}

/** 模拟 pi-ai provider：先回调 onPayload/onResponse，再吐 start + text_delta，最后靠 result() 收尾 */
function providerStream(replies: Reply[]) {
	let i = 0;
	return (model: any, _context: any, options: any) => {
		const reply = replies[Math.min(i++, replies.length - 1)];
		const gen = (async function* () {
			await options?.onPayload?.({ max_tokens: 256, temperature: 0.3 }, model);
			await options?.onResponse?.({ status: reply.status ?? 200, headers: reply.headers ?? {} }, model);
			yield { type: "start", partial: { ...reply.message } };
			yield { type: "text_delta", contentIndex: 0, delta: "hel", partial: { ...reply.message } };
		})();
		return Object.assign(gen, { result: async () => reply.message });
	};
}

/** provider 一直不返回，等着被 abort */
function hangingStream() {
	return (model: any, _context: any, options: any) => {
		const gen = (async function* () {
			await options?.onPayload?.({}, model);
			await new Promise<void>((_resolve, reject) => {
				const signal: AbortSignal | undefined = options?.signal;
				if (!signal) return;
				if (signal.aborted) return reject(new Error("aborted"));
				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		})();
		return Object.assign(gen, { result: async () => assistant({ stopReason: "aborted" }) });
	};
}

const readTool = (name = "read_file") =>
	({
		name,
		label: name,
		description: `run ${name}`,
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		execute: async (_id: string, params: any) => ({ content: [{ type: "text", text: `content:${params.path}` }] }),
	}) as any;

function setup(streamFn: any, tools: any[] = []) {
	const mem = new MemoryExporter();
	const agent = new Agent({ initialState: { systemPrompt: "you are a test agent", model: MODEL, tools }, streamFn });
	const handle = instrumentAgent(agent as any, { spanExporter: mem, serviceName: "agent-core-test" });
	return { agent, mem, handle };
}

const of = (mem: MemoryExporter, kind: CLSSpan["spanKind"]): CLSSpan[] => mem.spans.filter((s) => s.spanKind === kind);
const attr = (span: CLSSpan, key: string): unknown => span.attribute[key];

describe("agent-core adapter", () => {
	test("单轮：5 层结构与 CHAT 关键属性", async () => {
		const { agent, mem } = setup(providerStream([{ headers: { "x-request-id": "req_1" }, message: assistant() }]));
		await agent.prompt("hello there");

		const [entry] = of(mem, "entry");
		const [agentSpan] = of(mem, "agent");
		const [step] = of(mem, "step");
		const [chat] = of(mem, "chat");
		assert.ok(entry && agentSpan && step && chat, `span 缺失：${mem.spans.map((s) => s.spanKind).join(",")}`);

		assert.equal(entry.parentSpanID, "");
		assert.equal(entry.traceID, agentSpan.traceID);
		assert.equal(agentSpan.parentSpanID, entry.spanID);
		assert.equal(step.parentSpanID, agentSpan.spanID);
		assert.equal(chat.parentSpanID, step.spanID);

		assert.equal(attr(chat, "gen_ai.request.model"), "mock-model");
		assert.equal(attr(chat, "gen_ai.system"), "mock");
		assert.equal(attr(chat, "gen_ai.usage.input_tokens"), 12); // input 10 + cacheRead 2
		assert.equal(attr(chat, "gen_ai.usage.output_tokens"), 5);
		assert.equal(attr(chat, "http.response.status_code"), 200);
		assert.equal(attr(chat, "pi.provider.request_id"), "req_1");
		assert.equal(attr(chat, "pi.request.hooks"), "provider");
		assert.equal(attr(chat, "gen_ai.request.max_tokens"), 256);
		assert.equal(attr(chat, "gen_ai.request.temperature"), 0.3);
		assert.ok(Number(attr(chat, "gen_ai.response.time_to_first_token_ms")) >= 0);
		assert.match(String(attr(chat, "gen_ai.input.messages")), /hello there/);

		// 宿主标识
		assert.equal(attr(agentSpan, "gen_ai.agent.type"), "pi-agent-core");
		assert.equal(attr(chat, "pi.runtime"), "pi-agent-core");
		assert.equal(attr(agentSpan, "pi.agent.attempts"), 1);
	});

	test("工具：STEP 数 = 轮数，TOOL 挂在所属 STEP 下", async () => {
		const toolUse = assistant({
			stopReason: "toolUse",
			content: [
				{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "a.txt" } },
				{ type: "toolCall", id: "call_2", name: "read_file", arguments: { path: "b.txt" } },
			],
		});
		const { agent, mem } = setup(providerStream([{ message: toolUse }, { message: assistant() }]), [readTool()]);
		await agent.prompt("read both");

		const steps = of(mem, "step");
		const tools = of(mem, "tool");
		assert.equal(steps.length, 2);
		assert.equal(tools.length, 2);
		assert.deepEqual(
			tools.map((t) => attr(t, "gen_ai.tool.call.id")).sort(),
			["call_1", "call_2"],
		);
		for (const tool of tools) assert.equal(tool.parentSpanID, steps[0].spanID);
		assert.equal(tools[0].statusCode, "OK");
		assert.match(String(attr(tools[0], "gen_ai.tool.call.arguments")), /\.txt/);
		assert.equal(attr(of(mem, "agent")[0], "pi.tool.calls"), 2);
		assert.equal(of(mem, "chat").length, 2);
	});

	test("beforeToolCall 拦截：TOOL 记为失败但不会漏关", async () => {
		const toolUse = assistant({ stopReason: "toolUse", content: [{ type: "toolCall", id: "call_x", name: "read_file", arguments: { path: "a.txt" } }] });
		const { agent, mem } = setup(providerStream([{ message: toolUse }, { message: assistant() }]), [readTool()]);
		agent.beforeToolCall = async () => ({ block: true, reason: "denied by policy" });
		await agent.prompt("try");

		const [tool] = of(mem, "tool");
		assert.ok(tool);
		assert.equal(tool.statusCode, "ERROR");
		assert.equal(attr(tool, "error.type"), "ToolError");
		assert.equal(attr(of(mem, "agent")[0], "pi.tool.errors"), 1);
	});

	test("provider 报错：状态码来自 onResponse，ENTRY 记 ERROR", async () => {
		const failing = (model: any, _context: any, options: any) => {
			const gen = (async function* () {
				await options?.onPayload?.({}, model);
				await options?.onResponse?.({ status: 429, headers: { "x-request-id": "req_429" } }, model);
				throw new Error("429 Too Many Requests");
			})();
			return Object.assign(gen, { result: async () => assistant({ stopReason: "error", errorMessage: "429 Too Many Requests" }) });
		};
		const { agent, mem } = setup(failing);
		await agent.prompt("boom");

		const [chat] = of(mem, "chat");
		const [entry] = of(mem, "entry");
		assert.equal(chat.statusCode, "ERROR");
		assert.equal(attr(chat, "http.response.status_code"), 429);
		assert.equal(attr(chat, "pi.provider.request_id"), "req_429");
		assert.equal(entry.statusCode, "ERROR");
		assert.equal(attr(entry, "error.type"), "ERROR");
	});

	test("abort：CHAT 标 aborted，ENTRY 记 ABORTED", async () => {
		const { agent, mem } = setup(hangingStream());
		const running = agent.prompt("hang");
		await new Promise((resolve) => setTimeout(resolve, 30));
		agent.abort();
		await running;

		const [entry] = of(mem, "entry");
		assert.equal(entry.statusCode, "ERROR");
		assert.equal(attr(entry, "error.type"), "ABORTED");
		const [chat] = of(mem, "chat");
		assert.equal(chat.statusCode, "ERROR");
	});

	test("sessionId 未设置时自生成，多轮共用同一 session", async () => {
		const { agent, mem } = setup(providerStream([{ message: assistant() }]));
		assert.equal(agent.sessionId, undefined);
		await agent.prompt("one");
		await agent.prompt("two");

		const entries = of(mem, "entry");
		assert.equal(entries.length, 2);
		assert.ok(entries[0].sessionID);
		assert.equal(entries[0].sessionID, entries[1].sessionID);
		assert.notEqual(entries[0].spanID, entries[1].spanID);
	});

	test("detach：还原宿主方法，不再产生 span", async () => {
		const { agent, mem, handle } = setup(providerStream([{ message: assistant() }]));
		const before = agent.prompt;
		await agent.prompt("one");
		const count = mem.spans.length;
		assert.ok(count > 0);

		handle.detach();
		assert.notEqual(agent.prompt, before);
		await agent.prompt("two");
		assert.equal(mem.spans.length, count);
	});
});
