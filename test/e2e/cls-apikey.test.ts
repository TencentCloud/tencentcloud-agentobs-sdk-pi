// API Key 鉴权：配置解析、CLS 直传（x-cls-apikey + raw deflate，替换 SDK 发送步骤）、失败分类、代理，
// 以及 OTLP 通道对 CLS 接入点自动补 x-cls-apikey / topic_id 请求头。
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { beforeEach, describe, test } from "node:test";
import { ClsExporter, type CLSSpan, createAgentObsExtension, resolveConfig } from "../../dist/index.js";
import { buildSpan } from "../../dist/span.js";
import { createHarness } from "./harness.ts";

const require = createRequire(import.meta.url);
const { AsyncClient, LogGroup } = require("tencentcloud-cls-sdk-js");

const BASE = { CLS_ENDPOINT: "ap-guangzhou.cls.tencentcs.com", CLS_TOPIC_ID: "topic-1" };
const API_KEY_INVALID = "AGENTOBS_API_KEY / CLS_API_KEY (must be printable ASCII without whitespace)";

interface Received {
	url: string;
	headers: http.IncomingHttpHeaders;
	fields: Array<Record<string, string>>;
}

/** 本地 mock CLS：记录请求（含代理场景下的绝对 URL），按固定状态码应答 */
async function startMockCls(status = 200, body = "") {
	const received: Received[] = [];
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			const decoded = new LogGroup().decode(zlib.inflateRawSync(Buffer.concat(chunks)));
			const fields = decoded.logGroupList.flatMap((g: any) => g.logs.map((l: any) => Object.fromEntries(l.contents.map((c: any) => [c.key, c.value]))));
			received.push({ url: req.url ?? "", headers: req.headers, fields });
			res.writeHead(status, { "x-cls-requestid": `cls-${received.length}` });
			res.end(body);
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const port = (server.address() as AddressInfo).port;
	return { received, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function span(name: string): CLSSpan {
	const now = Date.now();
	return buildSpan({
		spanKind: "chat",
		traceID: "a".repeat(32),
		spanID: "b".repeat(16),
		sessionID: "s",
		name,
		kind: "CLIENT",
		startMs: now,
		endMs: now + 1,
		host: "h",
		service: "pi-test",
		attribute: {},
	});
}

const warns: string[] = [];
const logger = { info() {}, warn: (m: string) => warns.push(m) };

/** 直接驱动 ClsExporter 发一条 span，返回计数 */
async function sendOne(opts: Parameters<typeof resolveConfig>[0], name = "chat apikey") {
	const exporter = new ClsExporter(resolveConfig({ exporter: "cls", topicId: "topic-1", ...opts }, {}), logger);
	exporter.export(span(name));
	await exporter.flush();
	await exporter.shutdown();
	const c = exporter as unknown as { sent: number; failed: number };
	return { sent: c.sent, failed: c.failed };
}

describe("API Key 配置解析", () => {
	test("只配 API Key 即视为 CLS 配置齐全，自动选择 cls；环境变量去首尾空白", () => {
		const cfg = resolveConfig({}, { ...BASE, CLS_API_KEY: "  cls_ik_env\n" });
		assert.equal(cfg.exporter, "cls");
		assert.equal(cfg.apiKey, "cls_ik_env");
		assert.deepEqual(cfg.missing, []);
	});

	test("显式 options 优先于 CLS_API_KEY；API Key 与 secret 同时存在时保留 API Key", () => {
		const cfg = resolveConfig({ apiKey: "cls_ik_opt" }, { ...BASE, CLS_API_KEY: "cls_ik_env", CLS_SECRET_ID: "a", CLS_SECRET_KEY: "b" });
		assert.equal(cfg.exporter, "cls");
		assert.equal(cfg.apiKey, "cls_ik_opt");
	});

	test("缺鉴权时提示里包含 AGENTOBS_API_KEY", () => {
		const cfg = resolveConfig({ exporter: "cls" }, BASE);
		assert.deepEqual(cfg.missing, ["AGENTOBS_API_KEY (or AGENTOBS_SECRET_ID + AGENTOBS_SECRET_KEY, or AGENTOBS_UIN)"]);
	});

	for (const [label, key] of [
		["空白", "bad key"],
		["全角字符", "keyＡabc"],
		["智能引号", "“key”"],
		["Latin-1 字符", "kéy"],
	] as const) {
		test(`含${label}的 API Key 判为配置错误，且不回退到 secret`, () => {
			const cfg = resolveConfig({}, { ...BASE, AGENTOBS_EXPORTER: "cls", CLS_API_KEY: key, CLS_SECRET_ID: "a", CLS_SECRET_KEY: "b" });
			assert.equal(cfg.exporter, "none");
			assert.equal(cfg.apiKey, "");
			assert.deepEqual(cfg.missing, [API_KEY_INVALID]);
			assert.ok(!cfg.missing.join(" ").includes(key));
		});
	}
});

describe("API Key 用于 OTLP 通道", () => {
	const OTLP = { AGENTOBS_EXPORTER: "otlp", CLS_TOPIC_ID: "topic-1", CLS_API_KEY: "cls_ik_k" };

	test("接入点是 CLS 时自动补 x-cls-apikey 与 topic_id", () => {
		const cfg = resolveConfig({}, { ...OTLP, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://ap-guangzhou.cls.tencentcs.com/v1/traces" });
		assert.equal(cfg.exporter, "otlp");
		assert.deepEqual(cfg.otlpHeaders, { "x-cls-apikey": "cls_ik_k", topic_id: "topic-1" });
		assert.deepEqual(cfg.warnings, []);
	});

	test("显式配置的同名头不覆盖：options 与 OTEL_EXPORTER_OTLP_*_HEADERS", () => {
		const viaOpts = resolveConfig(
			{ otlpEndpoint: "https://ap-guangzhou.cls.tencentyun.com/v1/traces", otlpHeaders: { "X-Cls-ApiKey": "mine" } },
			OTLP,
		);
		assert.deepEqual(viaOpts.otlpHeaders, { topic_id: "topic-1", "X-Cls-ApiKey": "mine" });
		const viaEnv = resolveConfig({}, {
			...OTLP,
			OTEL_EXPORTER_OTLP_ENDPOINT: "https://ap-guangzhou.cls.tencentcs.com",
			OTEL_EXPORTER_OTLP_TRACES_HEADERS: "topic_id=other",
		});
		assert.deepEqual(viaEnv.otlpHeaders, { "x-cls-apikey": "cls_ik_k" });
	});

	test("接入点不是 CLS 时不发送 key，并告警", () => {
		const cfg = resolveConfig({}, { ...OTLP, OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com:4318" });
		assert.equal(cfg.otlpHeaders, undefined);
		assert.match(cfg.warnings.join("\n"), /not a CLS host, the key is not sent/);
	});
});

describe("API Key 直传 CLS", () => {
	beforeEach(() => {
		warns.length = 0;
	});

	test("SDK 1.1.1 仍暴露被替换的私有发送步骤与字段", () => {
		assert.equal(typeof AsyncClient.prototype.sendLogs, "function");
		const client = new AsyncClient({ endpoint: "https://example.com", sourceIp: "127.0.0.1", uin: "0" });
		assert.equal(client.httpType, "https://");
		assert.equal(client.hostName, "example.com");
		assert.equal(typeof client.userAgent, "string");
	});

	test("真实 session → x-cls-apikey + raw deflate，无签名 / 弱鉴权头，span 树完整，日志不含 key", async () => {
		const cls = await startMockCls();
		const ext = createAgentObsExtension({
			exporter: "cls",
			endpoint: cls.url,
			topicId: "topic-e2e",
			apiKey: "cls_ik_test",
			secretId: "AKIDignored",
			secretKey: "ignored",
			logger,
		});
		const h = await createHarness({ factories: [ext] });
		h.llm.script(
			{ kind: "tools", calls: [{ id: "call_a", name: "read", args: { path: "a.txt" } }] },
			{ kind: "text", text: "done" },
		);
		await h.session.prompt("read a.txt");
		await h.close();
		const end = Date.now() + 5000;
		while (cls.received.reduce((n, r) => n + r.fields.length, 0) < 7 && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
		await cls.close();

		assert.deepEqual(warns, []);
		for (const req of cls.received) {
			assert.equal(req.url, "/structuredlog?topic_id=topic-e2e");
			assert.equal(req.headers["x-cls-apikey"], "cls_ik_test");
			assert.equal(req.headers["x-cls-compress-type"], "deflate");
			assert.equal(req.headers["content-type"], "application/x-protobuf");
			assert.match(String(req.headers["user-agent"]), /agentobs-pi-\d+\.\d+\.\d+/);
			assert.equal(req.headers.authorization, undefined);
			assert.equal(req.headers["x-cls-auth-mode"], undefined);
			assert.equal(req.headers["x-cls-uin"], undefined);
		}
		const kinds = cls.received.flatMap((r) => r.fields.map((f) => f.spanKind)).sort();
		assert.deepEqual(kinds, ["agent", "chat", "chat", "entry", "step", "step", "tool"]);
	});

	test("401 不重试，提示检查凭证，日志不含 key", async () => {
		const cls = await startMockCls(401, '{"errorcode":"Unauthorized","errormessage":"invalid api key"}');
		const counts = await sendOne({ endpoint: cls.url, apiKey: "cls_ik_wrong", retryTimes: 3 });
		await cls.close();
		assert.equal(cls.received.length, 1);
		assert.deepEqual(counts, { sent: 0, failed: 1 });
		const log = warns.join("\n");
		assert.match(log, /upload failed \(401 — CLS rejected the credentials, check CLS_API_KEY/);
		assert.ok(!log.includes("cls_ik_wrong"));
	});

	for (const status of [404, 413]) {
		test(`${status} 计为丢失而不是已发送`, async () => {
			const cls = await startMockCls(status);
			const counts = await sendOne({ endpoint: cls.url, apiKey: "cls_ik_test" });
			await cls.close();
			assert.equal(cls.received.length, 1);
			assert.deepEqual(counts, { sent: 0, failed: 1 });
			assert.match(warns.join("\n"), new RegExp(`upload failed \\(${status}\\), 1 spans lost`));
		});
	}

	test("签名鉴权遇到 404 同样计为丢失", async () => {
		const cls = await startMockCls(404);
		const counts = await sendOne({ endpoint: cls.url, secretId: "AKIDtest", secretKey: "secret-test" });
		await cls.close();
		assert.deepEqual(counts, { sent: 0, failed: 1 });
		assert.match(warns.join("\n"), /upload failed \(404\)/);
	});

	test("403 重试耗尽后能解析出状态码并提示检查凭证", async () => {
		const cls = await startMockCls(403);
		const counts = await sendOne({ endpoint: cls.url, apiKey: "cls_ik_test", retryTimes: 2 });
		await cls.close();
		assert.equal(cls.received.length, 2);
		assert.deepEqual(counts, { sent: 0, failed: 1 });
		assert.match(warns.join("\n"), /upload failed \(403 — CLS rejected the credentials/);
	});

	test("与 SDK 自带传输一样遵循 HTTP_PROXY", async () => {
		// 代理充当 CLS；目标域名无法解析，只有经过代理才能成功
		const proxy = await startMockCls();
		const saved = { HTTP_PROXY: process.env.HTTP_PROXY, NO_PROXY: process.env.NO_PROXY };
		process.env.HTTP_PROXY = proxy.url;
		delete process.env.NO_PROXY;
		let counts: { sent: number; failed: number };
		try {
			counts = await sendOne({ endpoint: "http://cls.example.invalid", apiKey: "cls_ik_test" }, "chat via proxy");
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			await proxy.close();
		}
		assert.deepEqual(counts, { sent: 1, failed: 0 });
		assert.equal(proxy.received.length, 1);
		assert.equal(proxy.received[0]!.url, "http://cls.example.invalid/structuredlog?topic_id=topic-1");
		assert.equal(proxy.received[0]!.headers["x-cls-apikey"], "cls_ik_test");
		assert.equal(proxy.received[0]!.fields[0]!.name, "chat via proxy");
	});

	test("不配 API Key 时不替换 SDK 发送步骤", () => {
		const exporter = new ClsExporter(resolveConfig({ exporter: "cls", endpoint: "https://x.cls.tencentcs.com", topicId: "t", secretId: "a", secretKey: "b" }, {}), logger);
		const client = (exporter as unknown as { client: object }).client;
		assert.equal(Object.prototype.hasOwnProperty.call(client, "sendLogs"), false);
		void exporter.shutdown();
	});
});
