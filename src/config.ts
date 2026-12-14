/**
 * 配置解析。凭证类变量以 AGENTOBS_* 为准（AGENTOBS_ENDPOINT / _TOPIC_ID / _API_KEY /
 * _SECRET_ID / _SECRET_KEY / _UIN / _SERVICE_NAME），同时兼容 tencentcloud-agentobs-sdk-dsh
 * 沿用下来的同名 CLS_* 变量；两者都设置时 AGENTOBS_* 优先并告警一次。
 * 显式 options 优先于所有环境变量。
 */

export type ExporterKind = "cls" | "otlp" | "console" | "none";
const EXPORTER_KINDS = new Set<ExporterKind>(["cls", "otlp", "console", "none"]);
/** OTLP 传输协议（OTel 规范取值）；grpc 暂不支持 */
export type OtlpProtocol = "http/protobuf" | "http/json";

export interface AgentObsOptions {
	enabled?: boolean;
	/** cls：直传 CLS；otlp：OTLP/HTTP 发往 Collector/后端；console：每个 span 一行 JSON（stderr 或文件）；none：只在内存里组装不输出 */
	exporter?: ExporterKind;
	/**
	 * OTLP 编码。默认 http/protobuf（OTel 规范默认值）；不传时读
	 * OTEL_EXPORTER_OTLP_TRACES_PROTOCOL / OTEL_EXPORTER_OTLP_PROTOCOL
	 */
	otlpProtocol?: OtlpProtocol;
	/**
	 * OTLP traces 完整地址（含 /v1/traces）。不传时由官方 exporter 按 OTel 规范读取
	 * OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT(+/v1/traces)，默认 http://localhost:4318/v1/traces
	 */
	otlpEndpoint?: string;
	/** OTLP 请求头；不传时读取 OTEL_EXPORTER_OTLP_TRACES_HEADERS / OTEL_EXPORTER_OTLP_HEADERS */
	otlpHeaders?: Record<string, string>;
	/** 单次导出超时；不传时读取 OTEL_EXPORTER_OTLP_TIMEOUT，默认 10000 */
	otlpTimeoutMs?: number;
	/** gzip / none；不传时读取 OTEL_EXPORTER_OTLP_COMPRESSION */
	otlpCompression?: "gzip" | "none";
	endpoint?: string;
	topicId?: string;
	/**
	 * CLS API Key（x-cls-apikey 请求头），不传时读 CLS_API_KEY。优先级 API Key > secretId/secretKey > uin。
	 * exporter=otlp 且接入点是 CLS 域名时，同样用于 OTLP 通道（自动补 x-cls-apikey / topic_id 请求头）
	 */
	apiKey?: string;
	secretId?: string;
	secretKey?: string;
	uin?: string;
	serviceName?: string;
	resourceAttributes?: Record<string, string>;
	captureContent?: boolean;
	contentMaxChars?: number;
	/** 向 LLM 请求注入 W3C traceparent（chat span），便于串联自建 LLM 网关链路 */
	propagateTraceparent?: boolean;
	consoleFile?: string;
	batchMaxSize?: number;
	maxBatchBytes?: number;
	maxQueueSize?: number;
	flushIntervalMs?: number;
	retryTimes?: number;
	debug?: boolean;
}

export interface ResolvedConfig {
	enabled: boolean;
	exporter: ExporterKind;
	otlpProtocol: OtlpProtocol;
	/** 仅显式传入的 OTLP 选项；undefined 表示交给官方 exporter 读 OTEL_EXPORTER_OTLP_* 环境变量 */
	otlpEndpoint?: string;
	otlpHeaders?: Record<string, string>;
	otlpTimeoutMs?: number;
	otlpCompression?: "gzip" | "none";
	endpoint: string;
	topicId: string;
	/** 已校验的 API Key；为空表示不用 API Key 鉴权 */
	apiKey: string;
	secretId: string;
	secretKey: string;
	uin: string;
	serviceName: string;
	resourceAttributes: Record<string, string>;
	captureContent: boolean;
	contentMaxChars: number;
	propagateTraceparent: boolean;
	consoleFile: string;
	batchMaxSize: number;
	maxBatchBytes: number;
	maxQueueSize: number;
	flushIntervalMs: number;
	retryTimes: number;
	debug: boolean;
	/** exporter=cls 但配置不全时列出缺失项，此时自动降级为 none */
	missing: string[];
	/** 非致命配置问题（如不支持的 OTLP 协议已降级），启动时告警一次 */
	warnings: string[];
}

const FALSY = new Set(["FALSE", "NO", "OFF", "DISABLED", "0"]);
const TRUTHY = new Set(["TRUE", "YES", "ON", "ENABLED", "1"]);

function envBool(env: NodeJS.ProcessEnv, key: string): boolean | undefined {
	const raw = env[key]?.trim().toUpperCase();
	if (raw === undefined || raw === "") return undefined;
	if (TRUTHY.has(raw)) return true;
	if (FALSY.has(raw)) return false;
	return undefined;
}

function envInt(env: NodeJS.ProcessEnv, key: string): number | undefined {
	const raw = env[key];
	if (!raw) return undefined;
	const n = Number.parseInt(raw, 10);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * 读取具有新旧两个名字的环境变量：AGENTOBS_* 优先，CLS_* 作为兼容回落。
 * 两者都设且值不同时告警一次（否则用户以为改的名字没生效），告警文案只给变量名、不回显值。
 */
function envAlias(env: NodeJS.ProcessEnv, key: string, legacy: string, warnings: string[]): string | undefined {
	const primary = env[key]?.trim();
	const fallback = env[legacy]?.trim();
	if (primary) {
		if (fallback && fallback !== primary) warnings.push(`both ${key} and ${legacy} are set with different values, using ${key}`);
		return primary;
	}
	return fallback || undefined;
}

export function parseResourceAttributes(raw: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!raw) return out;
	for (const pair of raw.split(",")) {
		const i = pair.indexOf("=");
		if (i <= 0) continue;
		const k = pair.slice(0, i).trim();
		if (k) out[k] = pair.slice(i + 1).trim();
	}
	return out;
}

/**
 * 规范化 CLS 接入点，保证默认走 HTTPS。
 * tencentcloud-cls-sdk-js@1.1.1 AsyncClient 构造函数（dist/asyncClient.js L73-84）对不带 scheme 的
 * endpoint 默认使用 http://，因此这里不能剥掉 scheme（dsh 版 cls-flusher.js L37 剥掉后会明文上报）。
 * 仅当用户显式写 http:// 时才保留明文（本地联调 / 内网代理）。
 */
export function normalizeEndpoint(raw: string): string {
	const v = raw.trim().replace(/\/+$/, "");
	if (v === "") return "";
	if (/^https?:\/\//i.test(v)) return v.replace(/^(https?):\/\//i, (_m, p: string) => `${p.toLowerCase()}://`);
	return `https://${v}`;
}

const API_KEY_INVALID = "AGENTOBS_API_KEY / CLS_API_KEY (must be printable ASCII without whitespace)";
const CLS_HOST = /\.cls\.tencent(cs|yun)\.com$/i;

/**
 * exporter=otlp 且接入点是 CLS 时，用 API Key 补齐 CLS OTLP 所需的 x-cls-apikey / topic_id 请求头。
 * 只认 CLS 官方域名，避免把 key 发给任意 Collector；用户已显式配置（options 或 OTEL_EXPORTER_OTLP_*_HEADERS）的同名头不覆盖。
 * 官方 exporter 会把这里传入的头与环境变量里的头合并，所以只需给出缺的那几个。
 */
function clsOtlpHeaders(apiKey: string, topicId: string, opts: AgentObsOptions, env: NodeJS.ProcessEnv, warnings: string[]): Record<string, string> | undefined {
	const target = opts.otlpEndpoint ?? env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "";
	let host = "";
	try {
		host = new URL(target).hostname;
	} catch {
		// 地址缺省或非法：交给官方 exporter 处理，这里不注入
	}
	if (!CLS_HOST.test(host)) {
		warnings.push("AGENTOBS_API_KEY / CLS_API_KEY is set but the OTLP endpoint is not a CLS host, the key is not sent");
		return opts.otlpHeaders;
	}
	const present = new Set(
		[...Object.keys(opts.otlpHeaders ?? {}), ...[env.OTEL_EXPORTER_OTLP_HEADERS, env.OTEL_EXPORTER_OTLP_TRACES_HEADERS].flatMap((raw) =>
			(raw ?? "").split(",").map((pair) => pair.split("=")[0]!.trim()),
		)].map((k) => k.toLowerCase()),
	);
	const headers: Record<string, string> = {};
	if (!present.has("x-cls-apikey")) headers["x-cls-apikey"] = apiKey;
	if (topicId && !present.has("topic_id")) headers.topic_id = topicId;
	return { ...headers, ...(opts.otlpHeaders ?? {}) };
}

/**
 * 协议：显式选项 > OTEL_EXPORTER_OTLP_TRACES_PROTOCOL > OTEL_EXPORTER_OTLP_PROTOCOL > http/protobuf。
 * grpc 不支持（需要 @grpc/grpc-js 且端口语义不同），遇到时记入 warnings 并降级到 http/protobuf，
 * 由扩展启动时告警，避免“以为在发 gRPC，实际 4317 端口收到 HTTP 请求”这种静默失败。
 */
function resolveOtlpProtocol(opt: OtlpProtocol | undefined, env: NodeJS.ProcessEnv, warnings: string[], exporter: ExporterKind): OtlpProtocol {
	const raw = (opt ?? env.OTEL_EXPORTER_OTLP_TRACES_PROTOCOL ?? env.OTEL_EXPORTER_OTLP_PROTOCOL ?? "").trim().toLowerCase();
	if (raw === "http/json") return "http/json";
	if (raw === "" || raw === "http/protobuf") return "http/protobuf";
	if (exporter === "otlp") warnings.push(`OTEL_EXPORTER_OTLP_PROTOCOL=${raw} unsupported (use http/protobuf or http/json), falling back to http/protobuf`);
	return "http/protobuf";
}

export function resolveConfig(opts: AgentObsOptions = {}, env: NodeJS.ProcessEnv = process.env): ResolvedConfig {
	const warnings: string[] = [];
	const endpoint = normalizeEndpoint(opts.endpoint ?? envAlias(env, "AGENTOBS_ENDPOINT", "CLS_ENDPOINT", warnings) ?? "");
	const topicId = opts.topicId ?? envAlias(env, "AGENTOBS_TOPIC_ID", "CLS_TOPIC_ID", warnings) ?? "";
	// API Key 原样放进请求头：空白、控制字符或全角/智能引号等非 ASCII 字符会让每次请求失败，因此启动时就判为配置错误，
	// 且不静默回退到 secretId/uin（否则用户以为在用 API Key）
	const rawApiKey = (opts.apiKey ?? envAlias(env, "AGENTOBS_API_KEY", "CLS_API_KEY", warnings) ?? "").trim();
	const hasApiKey = rawApiKey !== "";
	const apiKeyValid = /^[\x21-\x7e]+$/.test(rawApiKey);
	const apiKey = apiKeyValid ? rawApiKey : "";
	const secretId = opts.secretId ?? envAlias(env, "AGENTOBS_SECRET_ID", "CLS_SECRET_ID", warnings) ?? "";
	const secretKey = opts.secretKey ?? envAlias(env, "AGENTOBS_SECRET_KEY", "CLS_SECRET_KEY", warnings) ?? "";
	const uin = opts.uin ?? envAlias(env, "AGENTOBS_UIN", "CLS_UIN", warnings) ?? "";
	const hasStrong = secretId !== "" && secretKey !== "";
	const hasWeak = uin !== "" && /^\d+$/.test(uin);
	const hasAuth = hasApiKey ? apiKeyValid : hasStrong || hasWeak;
	const clsComplete = endpoint !== "" && topicId !== "" && hasAuth;

	// 选择顺序：显式 options > AGENTOBS_EXPORTER > OTEL_TRACES_EXPORTER（OTel 标准变量）> CLS 配置齐全则 cls > none
	const pick = (raw: string | undefined): ExporterKind | undefined => {
		const v = raw?.split(",")[0]?.trim().toLowerCase() as ExporterKind | undefined;
		return v && EXPORTER_KINDS.has(v) ? v : undefined;
	};
	let exporter: ExporterKind =
		opts.exporter ?? pick(env.AGENTOBS_EXPORTER) ?? pick(env.OTEL_TRACES_EXPORTER) ?? (clsComplete ? "cls" : "none");

	const missing: string[] = [];
	if (exporter === "cls" && !clsComplete) {
		if (!endpoint) missing.push("AGENTOBS_ENDPOINT");
		if (!topicId) missing.push("AGENTOBS_TOPIC_ID");
		if (!hasAuth) {
			if (hasApiKey) missing.push(API_KEY_INVALID);
			else missing.push(uin ? "AGENTOBS_UIN (must be digits only)" : "AGENTOBS_API_KEY (or AGENTOBS_SECRET_ID + AGENTOBS_SECRET_KEY, or AGENTOBS_UIN)");
		}
		exporter = "none";
	}

	let otlpHeaders = opts.otlpHeaders;
	if (exporter === "otlp" && hasApiKey) {
		if (apiKeyValid) otlpHeaders = clsOtlpHeaders(apiKey, topicId, opts, env, warnings);
		else warnings.push(`${API_KEY_INVALID}, not sent with OTLP`);
	}

	// 内容采集默认开启（与 dsh 版一致），可用 OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=false 关闭
	const captureEnv = envBool(env, "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT");

	return {
		enabled: opts.enabled ?? envBool(env, "AGENTOBS_ENABLED") ?? true,
		exporter,
		otlpProtocol: resolveOtlpProtocol(opts.otlpProtocol, env, warnings, exporter),
		otlpEndpoint: opts.otlpEndpoint,
		otlpHeaders,
		otlpTimeoutMs: opts.otlpTimeoutMs,
		otlpCompression: opts.otlpCompression,
		endpoint,
		topicId,
		apiKey,
		secretId,
		secretKey,
		uin,
		serviceName: opts.serviceName ?? envAlias(env, "AGENTOBS_SERVICE_NAME", "CLS_SERVICE_NAME", warnings) ?? env.OTEL_SERVICE_NAME ?? "pi-coding-agent",
		resourceAttributes: { ...parseResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES), ...(opts.resourceAttributes ?? {}) },
		captureContent: opts.captureContent ?? captureEnv ?? true,
		contentMaxChars: opts.contentMaxChars ?? envInt(env, "AGENTOBS_CONTENT_MAX_CHARS") ?? 128_000,
		propagateTraceparent: opts.propagateTraceparent ?? envBool(env, "AGENTOBS_PROPAGATE_TRACEPARENT") ?? false,
		consoleFile: opts.consoleFile ?? env.AGENTOBS_CONSOLE_FILE ?? "",
		batchMaxSize: opts.batchMaxSize ?? 32,
		maxBatchBytes: opts.maxBatchBytes ?? 10 * 1024 * 1024,
		maxQueueSize: opts.maxQueueSize ?? 2048,
		flushIntervalMs: opts.flushIntervalMs ?? 5_000,
		retryTimes: opts.retryTimes ?? 3,
		debug: opts.debug ?? envBool(env, "AGENTOBS_DEBUG") ?? false,
		missing,
		warnings,
	};
}
