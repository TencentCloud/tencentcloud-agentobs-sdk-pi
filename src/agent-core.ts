/**
 * 裸 @earendil-works/pi-agent-core 的可观测接入。
 *
 * 与 ./extension 的差别：agent-core 没有扩展总线（没有 pi.on / ExtensionAPI / ctx.sessionManager），
 * 但 Agent 的钩子都是实例属性，createLoopConfig() 每次请求都从实例读取（agent.js:303），
 * 因此 instrumentAgent(agent) 在构造之后原地打补丁即可，客户不用改 new Agent({...})。
 *
 * 事件映射（agent-core@1.3.0）：
 *   一次 prompt()/continue()  → ENTRY/AGENT（agent_start … agent_end）
 *   turn_start / turn_end     → STEP
 *   streamFn 入口 + onPayload → CHAT（context / before_provider_headers / before_provider_request）
 *   onResponse                → CHAT 的 http.response.status_code、request id
 *   tool_execution_start/end  → TOOL（带 durationMs，比 Pi 扩展版更准）
 *
 * 与 Pi 版的数据差异（已写进 README）：
 *  - 没有 agent 级重试，pi.agent.attempts 恒为 1；
 *  - turn_start 不带 turnIndex，pi.turn_index 按本 run 内自增计；
 *  - 失败路径靠 agent-core 合成的 assistant 消息（stopReason=error|aborted + errorMessage）识别。
 */
import { randomUUID } from "node:crypto";
import process from "node:process";
import { resolveConfig } from "./config.ts";
import { type Logger, stderrLogger } from "./exporters.ts";
import { type CreateExtensionOptions, sharedExporter, warnConfigOnce } from "./index.ts";
import { type MinimalCtx, PiTracer } from "./tracer.ts";

/**
 * 结构化最小 Agent 面：运行时不 import @earendil-works/pi-agent-core，
 * 只依赖这四个成员，避免把宿主的版本钉死（peerDependency 可选）。
 */
export interface AgentCoreLike {
	readonly state: {
		readonly model?: { readonly id?: string; readonly provider?: string; readonly api?: string } | undefined;
		readonly systemPrompt?: string;
		readonly thinkingLevel?: string;
		readonly tools: ReadonlyArray<{ readonly name: string; readonly description?: unknown; readonly parameters?: unknown }>;
	};
	sessionId?: string;
	readonly toolExecution?: string;
	streamFunction: (...args: any[]) => any;
	prompt: (...args: any[]) => any;
	continue?: (...args: any[]) => any;
	subscribe(listener: (event: any, signal?: any) => unknown): () => void;
}

export interface InstrumentAgentOptions extends CreateExtensionOptions {
	/** 会话 id；优先级：本函数 > agent.sessionId > 进程内自动生成 */
	getSessionId?: () => string | undefined;
	/** span 里的 pi.session.cwd，默认 process.cwd() */
	cwd?: string;
}

export interface AgentObsHandle {
	/** 采集开关关闭（AGENTOBS_ENABLED=false）时为 undefined */
	readonly tracer: PiTracer | undefined;
	flush(): Promise<void>;
	/** 摘掉所有补丁，不再产生新 span，但不关闭已开的 entry */
	detach(): void;
	/** detach + 关闭未结束的 entry（记为 INTERRUPTED）并 flush */
	shutdown(): Promise<void>;
}

const NOOP_HANDLE: AgentObsHandle = {
	tracer: undefined,
	flush: async () => {},
	detach: () => {},
	shutdown: async () => {},
};

/**
 * 挂在 agent 实例上的 handle 标记（Symbol.for 跨模块实例也能认出来）：
 * 同一 agent 重复 instrument 会挂两套 tracer、把 prompt 包两层，导致 span 全部翻倍。
 */
const HANDLE_KEY = Symbol.for("tencentcloud.agentobs.pi.agent");
type MarkedAgent = AgentCoreLike & { [HANDLE_KEY]?: AgentObsHandle };

/** prompt() 的输入可能是 string、单条消息或消息数组；只取 user 的文本，用于 gen_ai.input.messages */
function promptText(input: unknown): string {
	const fromMessage = (msg: any): string => {
		if (!msg || msg.role !== "user") return "";
		if (typeof msg.content === "string") return msg.content;
		if (!Array.isArray(msg.content)) return "";
		return msg.content
			.filter((part: any) => part?.type === "text")
			.map((part: any) => String(part.text ?? ""))
			.join("");
	};
	if (typeof input === "string") return input;
	if (Array.isArray(input)) return input.map(fromMessage).filter(Boolean).join("\n");
	return fromMessage(input);
}

export function instrumentAgent(agent: AgentCoreLike, options: InstrumentAgentOptions = {}): AgentObsHandle {
	const marked = agent as MarkedAgent;
	if (marked[HANDLE_KEY]) return marked[HANDLE_KEY];

	const config = resolveConfig(options);
	if (!config.enabled) return NOOP_HANDLE;

	const logger: Logger = options.logger ?? stderrLogger;
	warnConfigOnce(config, logger, "agentobs-agent-core");
	const exporter = options.spanExporter ?? sharedExporter(config, logger);
	const tracer = new PiTracer(config, exporter, {
		getToolDefinitions: () =>
			agent.state.tools.map((tool) => ({ type: "function", name: tool.name, description: tool.description ?? null, parameters: tool.parameters })),
		agentType: "pi-agent-core",
		attributes: () => ({
			"pi.runtime": "pi-agent-core",
			"pi.tool.execution_mode": agent.toolExecution,
			"pi.thinking_level": agent.state.thinkingLevel,
		}),
	});

	// 宿主没设置 sessionId 时生成一个稳定 id；Tracer 按 sessionId 维护状态，为空会整条丢弃
	let generatedSid = "";
	const sessionId = (): string => {
		const explicit = options.getSessionId?.() ?? agent.sessionId;
		if (explicit) return explicit;
		generatedSid ||= `agent-core-${process.pid}-${randomUUID().slice(0, 8)}`;
		return generatedSid;
	};

	const ctx = {
		sessionManager: { getSessionId: sessionId },
		get model() {
			const model = agent.state.model;
			return model ? { provider: model.provider, id: model.id, api: model.api } : undefined;
		},
		get cwd() {
			return options.cwd ?? process.cwd();
		},
	} as unknown as MinimalCtx;

	let shuttingDown = false;
	let activeCallbacks = 0;
	// 采集逻辑内部异常只告警，绝不影响宿主 agent
	const safe = (name: string, fn: () => void): void => {
		// shutdown 已关闭会话，在途 provider 钩子与 run 结算不能再创建状态；
		// 普通 detach 不关闭 entry，仍允许已启动的 run 结算。
		if (shuttingDown) return;
		activeCallbacks++;
		try {
			fn();
		} catch (err) {
			logger.warn(`[agentobs-agent-core] ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			activeCallbacks--;
		}
	};

	let turnIndex = 0;
	let lastStop: string | undefined;
	/** run() 记下本次调用的输入；真正的 ENTRY 要等 agent_start 确认 run 启动后才开 */
	let pending: { kind: "prompt" | "continue"; args: any[]; entry?: boolean } | undefined;

	const unsubscribe = agent.subscribe((event) => {
		switch (event?.type) {
			case "agent_start": {
				turnIndex = 0;
				lastStop = undefined;
				const started = pending;
				// 被 agent-core 拒绝的调用根本走不到这里，因此不会留下 ENTRY
				safe("before_agent_start", () => {
					if (!started) return;
					const text = started.kind === "prompt" ? promptText(started.args[0]) : "";
					tracer.onBeforeAgentStart(
						text ? { messageType: "user", prompt: text, images: started.args[1], systemPrompt: agent.state.systemPrompt } : { messageType: "other", systemPrompt: agent.state.systemPrompt },
						ctx,
					);
				});
				safe("agent_start", () => tracer.onAgentStart(ctx));
				// 本次 run 已经真正启动；只有启动过的 run 才在结束时结算
				if (started) started.entry = true;
				break;
			}
			case "turn_start":
				// agent-core 的 turn_start 不带 turnIndex，按 run 内序号替代
				safe("turn_start", () => tracer.onTurnStart({ turnIndex: turnIndex++ }, ctx));
				break;
			case "turn_end":
				safe("turn_end", () => tracer.onTurnEnd(ctx));
				break;
			case "message_start":
				safe("message_start", () => tracer.onMessageStart(event, ctx));
				break;
			case "message_update":
				safe("message_update", () => tracer.onMessageUpdate(event, ctx));
				break;
			case "message_end":
				if (event?.message?.role === "assistant") lastStop = event.message.stopReason;
				safe("message_end", () => tracer.onMessageEnd(event, ctx));
				break;
			case "tool_execution_start":
				safe("tool_execution_start", () => tracer.onToolExecutionStart(event, ctx));
				break;
			case "tool_execution_end":
				safe("tool_execution_end", () => tracer.onToolExecutionEnd(event, ctx));
				break;
			case "agent_end":
				safe("agent_end", () => tracer.onAgentEnd(ctx));
				break;
			default:
				// tool_execution_update 等事件不参与 span 建模
				break;
		}
	});

	const originals = { streamFunction: agent.streamFunction, prompt: agent.prompt, continue: agent.continue };

	// CHAT 的生命周期挂在 streamFn 上：agent-core 没有 headers / request 回调，
	// 但 streamFunction 收到的 options 就是最终发给 provider 的那一份（agent-loop.js:271）。
	const wrappedStream = (model: any, context: any, streamOptions: any = {}) => {
		const headers = { ...(streamOptions?.headers ?? {}) };
		safe("context", () => tracer.onContext(ctx));
		safe("before_provider_headers", () => tracer.onBeforeProviderHeaders({ headers }, ctx));
		const withHooks = {
			...streamOptions,
			headers,
			onPayload: (payload: unknown, payloadModel: unknown) => {
				safe("before_provider_request", () => tracer.onBeforeProviderRequest({ payload }, ctx));
				return streamOptions?.onPayload?.(payload, payloadModel);
			},
			onResponse: (response: any, responseModel: unknown) => {
				safe("after_provider_response", () => tracer.onAfterProviderResponse({ status: response?.status, headers: response?.headers }, ctx));
				return streamOptions?.onResponse?.(response, responseModel);
			},
		};
		return originals.streamFunction.call(agent, model, context, withHooks);
	};
	agent.streamFunction = wrappedStream;

	const run = async (kind: "prompt" | "continue", fn: (...args: any[]) => any, args: any[]): Promise<unknown> => {
		// agent-core 在 activeRun 存在时会直接抛错（"Agent is already processing..."），
		// 此时既不能动进行中 run 的状态，也不能开 ENTRY。
		if ((agent as { activeRun?: unknown }).activeRun) return fn.apply(agent, args);
		const started: { kind: "prompt" | "continue"; args: any[]; entry?: boolean } = { kind, args };
		pending = started;
		try {
			return await fn.apply(agent, args);
		} finally {
			if (pending === started) pending = undefined;
			// agent-core 没有 agent_settled：真正启动过的 run 结束（含失败/abort）才关 ENTRY
			if (started.entry) safe("agent_settled", () => tracer.onAgentSettled({ aborted: lastStop === "aborted" }, ctx));
		}
	};

	const wrappedPrompt = (...args: any[]) => run("prompt", originals.prompt, args);
	agent.prompt = wrappedPrompt;
	let wrappedContinue: ((...args: any[]) => Promise<unknown>) | undefined;
	if (originals.continue) {
		wrappedContinue = (...args: any[]) => run("continue", originals.continue!, args);
		agent.continue = wrappedContinue;
	}

	let detached = false;
	const detach = (): void => {
		if (detached) return;
		detached = true;
		try {
			unsubscribe?.();
		} catch {
			// 宿主已销毁
		}
		// 只还原仍是我们包上去的那一层：宿主之后自己换过的方法不能覆盖
		if (agent.streamFunction === wrappedStream) agent.streamFunction = originals.streamFunction;
		if (agent.prompt === wrappedPrompt) agent.prompt = originals.prompt;
		if (originals.continue && agent.continue === wrappedContinue) agent.continue = originals.continue;
		try {
			delete marked[HANDLE_KEY];
		} catch {
			// 冻结对象等宿主
		}
	};

	let shutdownInFlight: Promise<void> | undefined;
	const handle: AgentObsHandle = {
		tracer,
		flush: () => exporter.flush(),
		detach,
		shutdown: () => {
			if (shutdownInFlight) return shutdownInFlight;
			shuttingDown = true;
			// 先登记结算 Promise：detach / onSessionShutdown 也可能同步调用宿主代码并重入 shutdown。
			let complete!: (work: Promise<void>) => void;
			const completion = new Promise<void>((resolve) => { complete = resolve; });
			shutdownInFlight = completion;
			complete((async () => {
				try {
					detach();
					// getSessionId 等宿主回调可以在采集栈内调用 shutdown；待该同步栈退出后再清理。
					if (activeCallbacks > 0) await Promise.resolve();
					await tracer.onSessionShutdown(ctx);
				} finally {
					shutdownInFlight = undefined;
				}
			})());
			return completion;
		},
	};
	// 幂等标记：重复 instrument 直接复用同一个 handle
	Object.defineProperty(marked, HANDLE_KEY, { value: handle, configurable: true, enumerable: false });
	return handle;
}
