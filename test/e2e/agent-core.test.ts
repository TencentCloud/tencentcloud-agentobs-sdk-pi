// 裸 @earendil-works/pi-agent-core 接入：真实 Agent + 脚本化 provider（不发网络请求），
// 断言 instrumentAgent(agent) 产出的 5 层 span 结构与 Pi 扩展版一致，并覆盖 agent-core 特有的路径：
// steering / followUp+continue / 工具抛错 / 并行部分失败 / blocked tool / provider 错误 / abort /
// captureContent / 截断 / 消息对象与图片 / traceparent / enabled / detach。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent, type AgentTool, type StreamFn } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";
import { Type } from "@earendil-works/pi-ai";
import { type AgentCoreLike, instrumentAgent } from "../../dist/agent-core.js";
import { MemoryExporter, type CLSSpan } from "../../dist/index.js";

const MODEL: Model<"openai-completions"> = {
	id: "mock-model",
	name: "Mock Model",
	api: "openai-completions",
	provider: "mock",
	baseUrl: "http://127.0.0.1:9",
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: false,
	contextWindow: 128_000,
	maxTokens: 4096,
};

function assistant(overrides: Record<string, unknown> = {}): AssistantMessage {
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
	} as AssistantMessage;
}

const toolUse = (calls: Array<{ id: string; name: string; args: Record<string, unknown> }>): AssistantMessage =>
	assistant({
		stopReason: "toolUse",
		content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args })),
	});

interface Reply {
	status?: number;
	headers?: Record<string, string>;
	message: AssistantMessage;
}

/** 模拟 pi-ai provider：先回调 onPayload/onResponse，再吐 start + text_delta，最后靠 result() 收尾 */
function providerStream(replies: Reply[]): StreamFn {
	let i = 0;
	return (model, _context, options) => {
		const reply = replies[Math.min(i++, replies.length - 1)];
		const gen = (async function* () {
			await options?.onPayload?.({ max_tokens: 256, temperature: 0.3 }, model);
			await options?.onResponse?.({ status: reply.status ?? 200, headers: reply.headers ?? {} }, model);
			yield { type: "start", partial: { ...reply.message } } as AssistantMessageEvent;
			yield { type: "text_delta", contentIndex: 0, delta: "hel", partial: { ...reply.message } } as AssistantMessageEvent;
		})();
		return Object.assign(gen, { result: async () => reply.message }) as unknown as AssistantMessageEventStream;
	};
}

/**
 * 只产生一个终止事件的 provider 流（不发 start/message_update）：
 * produce 正常 resolve 即安静结束，抛错则原样抛给 agent loop。
 */
function terminalStream(
	produce: (model: Parameters<StreamFn>[0], options: Parameters<StreamFn>[2]) => Promise<void>,
	message: AssistantMessage,
): StreamFn {
	return (model, _context, options) =>
		({
			[Symbol.asyncIterator]() {
				let finished = false;
				return {
					async next(): Promise<IteratorResult<AssistantMessageEvent>> {
						if (finished) return { done: true, value: undefined };
						finished = true;
						await produce(model, options);
						return { done: true, value: undefined };
					},
				};
			},
			result: async () => message,
		}) as unknown as AssistantMessageEventStream;
}

/** provider 一直不返回，等着被 abort */
function hangingStream(): StreamFn {
	return terminalStream(async (model, options) => {
		await options?.onPayload?.({}, model);
		await new Promise<void>((_resolve, reject) => {
			const signal = options?.signal;
			if (!signal) return;
			if (signal.aborted) return reject(new Error("aborted"));
			signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
		});
	}, assistant({ stopReason: "aborted" }));
}

/** 用显式信号暂停真实 Agent 的 provider 流，避免依赖 sleep 来猜测 run 是否已启动。 */
function pausedProvider(beforeHooks = false, message = assistant()) {
	const ready = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const streamFn = terminalStream(async (model, options) => {
		const hooks = async () => {
			await options?.onPayload?.({ max_tokens: 256 }, model);
			await options?.onResponse?.({ status: 200, headers: {} }, model);
		};
		if (!beforeHooks) await hooks();
		ready.resolve();
		await release.promise;
		if (beforeHooks) await hooks();
	}, message);
	return { streamFn, ready: ready.promise, resume: release.resolve };
}

const readTool = (name = "read_file"): AgentTool =>
	({
		name,
		label: name,
		description: `run ${name}`,
		parameters: Type.Object({ path: Type.String() }),
		execute: async (_id: string, args: unknown) => {
			const params = args as { path?: string };
			return { content: [{ type: "text", text: `content:${params.path}` }] };
		},
	}) as AgentTool;

function setup(streamFn: StreamFn, tools: AgentTool[] = [], options: Record<string, unknown> = {}) {
	const mem = new MemoryExporter();
	const agent = new Agent({ initialState: { systemPrompt: "you are a test agent", model: MODEL, tools }, streamFn });
	const handle = instrumentAgent(agent as unknown as AgentCoreLike, { spanExporter: mem, serviceName: "agent-core-test", ...options });
	return { agent, mem, handle };
}

const of = (mem: MemoryExporter, kind: CLSSpan["spanKind"]): CLSSpan[] => mem.spans.filter((s) => s.spanKind === kind);
const attr = (span: CLSSpan, key: string): unknown => span.attribute[key];
const str = (span: CLSSpan, key: string): string => String(span.attribute[key] ?? "");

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
		assert.match(str(chat, "gen_ai.input.messages"), /hello there/);

		// 宿主标识
		assert.equal(attr(agentSpan, "gen_ai.agent.type"), "pi-agent-core");
		assert.equal(attr(chat, "pi.runtime"), "pi-agent-core");
		assert.equal(attr(agentSpan, "pi.agent.attempts"), 1);
	});

	test("工具：STEP 数 = 轮数，TOOL 挂在所属 STEP 下", async () => {
		const { agent, mem } = setup(providerStream([
			{ message: toolUse([{ id: "call_1", name: "read_file", args: { path: "a.txt" } }, { id: "call_2", name: "read_file", args: { path: "b.txt" } }]) },
			{ message: assistant() },
		]), [readTool()]);
		await agent.prompt("read both");

		const steps = of(mem, "step");
		const tools = of(mem, "tool");
		assert.equal(steps.length, 2);
		assert.equal(tools.length, 2);
		assert.deepEqual(tools.map((t) => str(t, "gen_ai.tool.call.id")).sort(), ["call_1", "call_2"]);
		for (const tool of tools) assert.equal(tool.parentSpanID, steps[0].spanID);
		assert.equal(tools[0].statusCode, "OK");
		assert.match(str(tools[0], "gen_ai.tool.call.arguments"), /\.txt/);
		assert.equal(attr(of(mem, "agent")[0], "pi.tool.calls"), 2);
		assert.equal(of(mem, "chat").length, 2);
	});

	test("beforeToolCall 拦截：TOOL 记为失败但不会漏关", async () => {
		const { agent, mem } = setup(providerStream([{ message: toolUse([{ id: "call_x", name: "read_file", args: { path: "a.txt" } }]) }, { message: assistant() }]), [readTool()]);
		agent.beforeToolCall = async () => ({ block: true, reason: "denied by policy" });
		await agent.prompt("try");

		const [tool] = of(mem, "tool");
		assert.ok(tool);
		assert.equal(tool.statusCode, "ERROR");
		assert.equal(attr(tool, "error.type"), "ToolError");
		assert.equal(attr(of(mem, "agent")[0], "pi.tool.errors"), 1);
	});

	test("工具抛错：并行时只影响出错的那个，ENTRY 仍成功", async () => {
		const badTool: AgentTool = {
			...readTool("bad"),
			execute: async () => {
				throw new Error("disk full");
			},
		} as AgentTool;
		const { agent, mem } = setup(providerStream([
			{ message: toolUse([{ id: "c_ok", name: "read_file", args: { path: "a.txt" } }, { id: "c_bad", name: "bad", args: { path: "b.txt" } }]) },
			{ message: assistant() },
		]), [readTool(), badTool]);
		await agent.prompt("go");

		const tools = of(mem, "tool");
		assert.equal(tools.length, 2);
		const bad = tools.find((t) => str(t, "gen_ai.tool.call.id") === "c_bad");
		const ok = tools.find((t) => str(t, "gen_ai.tool.call.id") === "c_ok");
		assert.ok(bad && ok);
		assert.equal(bad.statusCode, "ERROR");
		assert.equal(attr(bad, "error.type"), "ToolError");
		assert.equal(ok.statusCode, "OK");
		assert.equal(of(mem, "entry")[0].statusCode, "OK");
		assert.equal(attr(of(mem, "agent")[0], "pi.tool.errors"), 1);
	});

	test("provider 报错：状态码来自 onResponse，ENTRY 记 ERROR", async () => {
		const failing = terminalStream(async (model, options) => {
			await options?.onPayload?.({}, model);
			await options?.onResponse?.({ status: 429, headers: { "x-request-id": "req_429" } }, model);
			throw new Error("429 Too Many Requests");
		}, assistant({ stopReason: "error", errorMessage: "429 Too Many Requests" }));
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

	test("无 onResponse 的 HTTP 错误：状态码从 errorMessage 前缀解析", async () => {
		const failing = terminalStream(async () => {
			throw new Error("503 Service Unavailable");
		}, assistant({ stopReason: "error", errorMessage: "503 Service Unavailable" }));
		const { agent, mem } = setup(failing);
		await agent.prompt("boom");

		const [chat] = of(mem, "chat");
		assert.equal(chat.statusCode, "ERROR");
		assert.equal(attr(chat, "http.response.status_code"), 503);
		assert.equal(of(mem, "entry")[0].statusCode, "ERROR");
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
		assert.equal(of(mem, "chat")[0].statusCode, "ERROR");
	});

	test("steering：同一 ENTRY 内追加一轮，只多一个 STEP", async () => {
		const holder: { agent?: { steer(message: unknown): void } } = {};
		const steeredTool: AgentTool = {
			...readTool(),
			execute: async (_id: string, args: unknown) => {
				holder.agent?.steer({ role: "user", content: "再加一句", timestamp: Date.now() });
				const params = args as { path?: string };
				return { content: [{ type: "text", text: `content:${params.path}` }] };
			},
		} as AgentTool;
		const { agent, mem } = setup(providerStream([{ message: toolUse([{ id: "c1", name: "read_file", args: { path: "a.txt" } }]) }, { message: assistant() }]), [steeredTool]);
		holder.agent = agent;
		await agent.prompt("go");

		assert.equal(of(mem, "entry").length, 1);
		assert.equal(of(mem, "step").length, 2);
		assert.equal(of(mem, "chat").length, 2);
	});

	test("followUp + continue：开启新 run，新 ENTRY 与新 trace", async () => {
		const { agent, mem } = setup(providerStream([{ message: assistant() }]));
		await agent.prompt("one");
		agent.followUp({ role: "user", content: "two", timestamp: Date.now() });
		await agent.continue();

		const entries = of(mem, "entry");
		assert.equal(entries.length, 2);
		assert.notEqual(entries[0].traceID, entries[1].traceID);
		assert.equal(of(mem, "agent").length, 2);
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
		assert.notEqual(entries[0].traceID, entries[1].traceID);
	});

	test("captureContent=false：只上报结构与用量，不含消息与工具参数", async () => {
		const { agent, mem } = setup(providerStream([
			{ message: toolUse([{ id: "c1", name: "read_file", args: { path: "a.txt" } }]) },
			{ message: assistant() },
		]), [readTool()], { captureContent: false });
		await agent.prompt("secret prompt");

		for (const span of mem.spans) {
			for (const key of ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "gen_ai.system_instructions", "gen_ai.tool.definitions"]) {
				assert.equal(attr(span, key), undefined, `${span.spanKind} 不应包含 ${key}`);
			}
		}
		assert.equal(attr(of(mem, "chat")[0], "gen_ai.usage.output_tokens"), 5);
		// usage 只挂在 agent span 上（entry 只带结构，与 README 的属性表一致）
		assert.equal(attr(of(mem, "agent")[0], "gen_ai.usage.output_tokens"), 10);
		assert.equal(attr(of(mem, "agent")[0], "pi.llm.calls"), 2);
	});

	test("contentMaxChars：内容属性按上限截断", async () => {
		const { agent, mem } = setup(providerStream([{ message: assistant() }]), [], { contentMaxChars: 40 });
		await agent.prompt("x".repeat(200));

		const input = str(of(mem, "entry")[0], "gen_ai.input.messages");
		assert.match(input, /\[truncated\]$/);
		assert.ok(input.length < 64, `截断后长度 ${input.length}`);
	});

	test("prompt(消息对象 + 图片)：采集文本与图片元信息，不上传 base64", async () => {
		const { agent, mem } = setup(providerStream([{ message: assistant() }]));
		await agent.prompt({
			role: "user",
			content: [
				{ type: "text", text: "look at this" },
				{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
			],
			timestamp: Date.now(),
		});

		const input = str(of(mem, "chat")[0], "gen_ai.input.messages");
		assert.match(input, /look at this/);
		assert.match(input, /"mime_type":"image\/png"/);
		assert.ok(!input.includes("aGVsbG8="), "不应上报 base64");
	});

	test("traceparent：开启后注入真实请求头，与 chat span 一致", async () => {
		const seen: Array<Record<string, string>> = [];
		const inner = providerStream([{ message: assistant() }]);
		const streamFn: StreamFn = (model, context, options) => {
			seen.push(Object.fromEntries(Object.entries(options?.headers ?? {}).map(([k, v]) => [k, String(v)])));
			return inner(model, context, options);
		};
		const { agent, mem } = setup(streamFn, [], { propagateTraceparent: true });
		await agent.prompt("hi");

		const [chat] = of(mem, "chat");
		assert.equal(seen[0]?.traceparent, `00-${chat.traceID}-${chat.spanID}-01`);
	});

	test("enabled=false：不打补丁、不产生 span", async () => {
		const { agent, mem, handle } = setup(providerStream([{ message: assistant() }]), [], { enabled: false });
		assert.equal(Object.hasOwn(agent, "prompt"), false);
		await agent.prompt("one");
		assert.equal(mem.spans.length, 0);
		assert.equal(handle.tracer, undefined);
	});

	test("detach：还原宿主方法、幂等、不再产生 span", async () => {
		const { agent, mem, handle } = setup(providerStream([{ message: assistant() }]));
		await agent.prompt("one");
		const count = mem.spans.length;
		assert.ok(count > 0);

		handle.detach();
		assert.equal(agent.prompt, Object.getPrototypeOf(agent).prompt); // 还原到原型方法
		await agent.prompt("two");
		assert.equal(mem.spans.length, count);
		handle.detach(); // 幂等
	});

	test("detach 不覆盖宿主之后替换的 streamFunction", () => {
		const { agent, handle } = setup(providerStream([{ message: assistant() }]));
		const mine = providerStream([{ message: assistant({ content: [{ type: "text", text: "mine" }] }) }]);
		agent.streamFunction = mine;
		handle.detach();
		assert.equal(agent.streamFunction, mine, "宿主自己的替换不能被还原掉");
	});

	test("shutdown：在途 run 的迟到结算不重新创建 SessionState，允许重新 instrument", { timeout: 10_000 }, async () => {
		const provider = pausedProvider();
		const { agent, mem, handle } = setup(provider.streamFn);
		const sessions = handle.tracer!["sessions"];
		const running = agent.prompt("first");
		let closedSpans = 0;
		try {
			await provider.ready;
			assert.equal(sessions.size, 1);
			assert.equal(of(mem, "entry").length, 0);
			await assert.rejects(() => agent.prompt("second"), /already processing/);

			await handle.shutdown();
			assert.equal(sessions.size, 0);
			assert.equal(of(mem, "entry").length, 1);
			assert.equal(attr(of(mem, "entry")[0], "error.type"), "INTERRUPTED");
			assert.equal(attr(of(mem, "agent")[0], "error.type"), "INTERRUPTED");
			closedSpans = mem.spans.length;
		} finally {
			provider.resume();
			await running;
		}
		assert.equal(sessions.size, 0, "迟到的 agent_settled 不应创建空 session");
		assert.equal(mem.spans.length, closedSpans);
		assert.equal(agent.state.errorMessage, undefined, "shutdown 不应中止宿主 run");

		await handle.shutdown(); // 重复调用不应再次关闭 entry
		assert.equal(sessions.size, 0);
		assert.equal(mem.spans.length, closedSpans);

		const nextMem = new MemoryExporter();
		const next = instrumentAgent(agent as unknown as AgentCoreLike, { spanExporter: nextMem });
		assert.notEqual(next, handle);
		await agent.prompt("after shutdown");
		assert.equal(of(nextMem, "entry").length, 1);
		assert.equal(of(nextMem, "entry")[0].statusCode, "OK");
		assert.equal(mem.spans.length, closedSpans);
		await next.shutdown();
	});

	test("shutdown：flush 期间迟到的 provider 钩子仍转发给宿主，但不创建 session", { timeout: 10_000 }, async () => {
		const provider = pausedProvider(true, toolUse([{ id: "c1", name: "read_file", args: { path: "a.txt" } }]));
		const nextStream = providerStream([{ message: assistant() }]);
		let requests = 0;
		const stream: StreamFn = (...args) => (requests++ === 0 ? provider.streamFn : nextStream)(...args);
		const { agent, mem, handle } = setup(stream, [readTool()]);
		const sessions = handle.tracer!["sessions"];
		const flushStarted = Promise.withResolvers<void>();
		const finishFlush = Promise.withResolvers<void>();
		mem.flush = async () => {
			flushStarted.resolve();
			await finishFlush.promise;
		};
		const callbacks: Array<[string, number]> = [];
		agent.onPayload = () => { callbacks.push(["payload", sessions.size]); };
		agent.onResponse = () => { callbacks.push(["response", sessions.size]); };

		const running = agent.prompt("first");
		let shuttingDown: Promise<void> | undefined;
		try {
			await provider.ready;
			assert.equal(sessions.size, 1);
			shuttingDown = handle.shutdown();
			await flushStarted.promise;
			assert.equal(sessions.size, 0);
			const closedSpans = mem.spans.length;

			provider.resume();
			await running;
			assert.equal(requests, 2, "宿主应完成工具调用后的下一轮请求");
			assert.deepEqual(callbacks, [["payload", 0], ["response", 0], ["payload", 0], ["response", 0]],
				"迟到的 provider 钩子和下一轮请求不能重新创建 session，宿主回调仍需执行");
			assert.equal(sessions.size, 0, "迟到的结算不应创建空 session");
			assert.equal(mem.spans.length, closedSpans);
		} finally {
			provider.resume();
			finishFlush.resolve();
			await running;
			await shuttingDown;
		}
		assert.equal(sessions.size, 0);
	});

	test("shutdown：getSessionId 同步重入时，关闭当前采集栈创建的 entry", { timeout: 10_000 }, async () => {
		let triggered = false;
		let stopping: Promise<void> | undefined;
		let detachedImmediately = false;
		const fixture = setup(providerStream([{ message: assistant() }]), [], {
			getSessionId: () => {
				if (!triggered) {
					triggered = true;
					stopping = fixture.handle.shutdown();
					detachedImmediately = fixture.agent.prompt === Object.getPrototypeOf(fixture.agent).prompt;
				}
				return "reentrant-session";
			},
		});
		const { agent, mem, handle } = fixture;
		await agent.prompt("first");
		assert.ok(stopping);
		await stopping;
		assert.equal(detachedImmediately, true, "重入 shutdown 仍须立即摘掉补丁");
		const sessions = handle.tracer!["sessions"];
		assert.deepEqual([...sessions.values()].map((s) => ({ sid: s.sid, hasEntry: !!s.entry })), [],
			"getSessionId 返回后才创建的 entry 也必须被关闭和清理");
		assert.equal(of(mem, "entry").length, 1);
		assert.equal(attr(of(mem, "entry")[0], "error.type"), "INTERRUPTED");
		assert.equal(of(mem, "agent").length, 1);
		assert.equal(agent.state.errorMessage, undefined);
	});

	test("shutdown：清理时重入和并发调用共享 flush，失败后允许重试", { timeout: 10_000 }, async () => {
		let duringClose = false;
		let triggered = false;
		let nested: Promise<void> | undefined;
		const fixture = setup(providerStream([{ message: assistant() }]), [], {
			getSessionId: () => {
				if (duringClose && !triggered) {
					triggered = true;
					nested = fixture.handle.shutdown();
				}
				return "reentrant-close";
			},
		});
		const { agent, mem, handle } = fixture;
		await agent.prompt("normal run");
		const sessions = handle.tracer!["sessions"];
		assert.equal(sessions.size, 1);
		const closedSpans = mem.spans.length;
		const flushStarted = Promise.withResolvers<void>();
		const flush = Promise.withResolvers<void>();
		let flushCalls = 0;
		mem.flush = () => {
			flushCalls++;
			flushStarted.resolve();
			return flush.promise;
		};
		duringClose = true;
		const first = handle.shutdown();
		const sizeAtReturn = sessions.size;
		await flushStarted.promise;
		const second = handle.shutdown();
		const results = Promise.allSettled([first, second, ...(nested ? [nested] : [])]);
		const error = new Error("flush failed");
		try {
			assert.ok(nested, "清理 session 时也会调用宿主 getSessionId");
			assert.equal(sizeAtReturn, 0, "非重入的 shutdown 仍同步删除 session");
			assert.equal(flushCalls, 1, "同一 shutdown 的并发调用不应重复 flush");
		} finally {
			flush.reject(error);
			await results;
		}
		for (const result of await results) {
			assert.equal(result.status, "rejected");
			if (result.status === "rejected") assert.equal(result.reason, error);
		}
		mem.flush = async () => { flushCalls++; };
		await handle.shutdown();
		assert.equal(flushCalls, 2);
		assert.equal(sessions.size, 0);
		assert.equal(mem.spans.length, closedSpans);
	});

	test("detach：不提前关闭在途 entry，正常结算后仍可 shutdown 清理 session", { timeout: 10_000 }, async () => {
		const provider = pausedProvider();
		const { agent, mem, handle } = setup(provider.streamFn);
		const sessions = handle.tracer!["sessions"];
		const running = agent.prompt("first");
		try {
			await provider.ready;
			handle.detach();
			assert.equal(sessions.size, 1);
			assert.equal(of(mem, "entry").length, 0);
		} finally {
			provider.resume();
			await running;
		}
		assert.equal(of(mem, "entry").length, 1);
		assert.equal(of(mem, "entry")[0].statusCode, "OK");
		assert.equal(attr(of(mem, "entry")[0], "error.type"), undefined);
		const closedSpans = mem.spans.length;
		await handle.shutdown();
		assert.equal(sessions.size, 0);
		assert.equal(mem.spans.length, closedSpans);
	});

	test("重复 instrument：复用同一个 handle，span 不翻倍", async () => {
		const mem = new MemoryExporter();
		const agent = new Agent({ initialState: { systemPrompt: "sys", model: MODEL, tools: [] }, streamFn: providerStream([{ message: assistant() }]) });
		const first = instrumentAgent(agent as unknown as AgentCoreLike, { spanExporter: mem, serviceName: "agent-core-test" });
		const second = instrumentAgent(agent as unknown as AgentCoreLike, { spanExporter: mem, serviceName: "agent-core-test" });
		assert.equal(second, first, "第二次 instrument 应返回同一个 handle");

		await agent.prompt("hi");
		assert.equal(of(mem, "entry").length, 1);
		assert.equal(of(mem, "chat").length, 1);
	});

	test("空会话 continue()：抛错时不产生 ENTRY", async () => {
		const { agent, mem, handle } = setup(providerStream([{ message: assistant() }]));
		await assert.rejects(() => agent.continue!(), /No messages to continue from/);
		assert.equal(mem.spans.length, 0, "没启动的 run 不应留下任何 span");
		assert.equal(handle.tracer!["sessions"].size, 0);
		await handle.shutdown();
		assert.equal(handle.tracer!["sessions"].size, 0);
		assert.equal(mem.spans.length, 0);
	});

	test("最后一个消息是 assistant 且队列为空：continue() 抛错时不产生 ENTRY", async () => {
		const { agent, mem } = setup(providerStream([{ message: assistant() }]));
		await agent.prompt("one");
		const before = mem.spans.length;
		await assert.rejects(() => agent.continue!(), /Cannot continue from message role: assistant/);
		assert.equal(mem.spans.length, before, "被拒的 continue 不应额外产生 span");
	});

	test("运行中并发 prompt：被拒的调用不动进行中的 trace，也不产生 span", async () => {
		const slow: StreamFn = (_model, _context, options) => {
			const gen = (async function* () {
				await options?.onPayload?.({}, _model);
				await new Promise((resolve) => setTimeout(resolve, 120));
				yield { type: "start", partial: assistant() } as AssistantMessageEvent;
			})();
			return Object.assign(gen, { result: async () => assistant() }) as unknown as AssistantMessageEventStream;
		};
		const { agent, mem } = setup(slow);

		const a = agent.prompt("first");
		await new Promise((resolve) => setTimeout(resolve, 30));
		await assert.rejects(() => agent.prompt("second"), /already processing/);
		await a;

		const entries = of(mem, "entry");
		assert.equal(entries.length, 1, "被拒的调用不应产生 ENTRY");
		assert.equal(of(mem, "chat").length, 1);
		const traceIds = new Set(mem.spans.map((s) => s.traceID));
		assert.equal(traceIds.size, 1, "整次 run 的 span 必须在同一个 trace 下");
		assert.ok(entries[0].statusCode !== "ERROR", `进行中的 run 不应被误判失败：${entries[0].statusCode}`);
	});

	test("配置不完整：打印一次告警，不静默丢数据", () => {
		const keys = ["AGENTOBS_ENDPOINT", "AGENTOBS_TOPIC_ID", "AGENTOBS_API_KEY", "AGENTOBS_SECRET_ID", "AGENTOBS_SECRET_KEY", "AGENTOBS_UIN", "CLS_ENDPOINT", "CLS_TOPIC_ID", "CLS_API_KEY", "CLS_SECRET_ID", "CLS_SECRET_KEY", "CLS_UIN", "AGENTOBS_EXPORTER", "OTEL_TRACES_EXPORTER"];
		const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
		for (const k of keys) delete process.env[k];
		const key = Symbol.for("tencentcloud.agentobs.pi");
		const global = globalThis as Record<symbol, { warned: boolean }>;
		// 提示状态是进程级且惰性创建：先确保存在，再临时复位以便断言
		global[key] ??= { exporters: new Map(), owners: new Map(), nextInstance: 1, warned: false, exitHooked: false } as never;
		const g = global[key];
		const warnedBefore = g.warned;
		g.warned = false;
		try {
			const warns: string[] = [];
			const agent = new Agent({ initialState: { systemPrompt: "sys", model: MODEL, tools: [] }, streamFn: providerStream([{ message: assistant() }]) });
			instrumentAgent(agent as unknown as AgentCoreLike, { exporter: "cls", logger: { info: () => {}, warn: (m: string) => warns.push(m) } });
			assert.ok(warns.some((w) => w.includes("CLS 配置不完整")), `应提示配置不完整，实际：${JSON.stringify(warns)}`);
			assert.ok(warns.some((w) => w.includes("AGENTOBS_ENDPOINT")));
		} finally {
			for (const k of keys) if (saved[k] !== undefined) process.env[k] = saved[k];
			g.warned = warnedBefore;
		}
	});
});
