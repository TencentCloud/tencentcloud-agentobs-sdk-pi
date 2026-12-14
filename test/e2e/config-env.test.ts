// 环境变量命名：AGENTOBS_* 优先，CLS_* 作为兼容回落（与 tencentcloud-agentobs-sdk-dsh 的旧变量名对齐）。
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { resolveConfig } from "../../dist/index.js";

const FULL = {
	AGENTOBS_ENDPOINT: "ap-guangzhou.cls.tencentcs.com",
	AGENTOBS_TOPIC_ID: "topic-1",
	AGENTOBS_API_KEY: "cls_ik_agentobs",
};

const LEGACY = {
	CLS_ENDPOINT: "ap-shanghai.cls.tencentcs.com",
	CLS_TOPIC_ID: "topic-legacy",
	CLS_API_KEY: "cls_ik_legacy",
};

describe("环境变量 AGENTOBS_* / CLS_*", () => {
	test("只设置 AGENTOBS_* 即可用，7 个变量都能被解析", () => {
		const cfg = resolveConfig(
			{},
			{
				...FULL,
				AGENTOBS_SECRET_ID: "AKIDagentobs",
				AGENTOBS_SECRET_KEY: "secret-agentobs",
				AGENTOBS_UIN: "1234567890",
				AGENTOBS_SERVICE_NAME: "svc-agentobs",
			},
		);
		assert.equal(cfg.exporter, "cls");
		assert.equal(cfg.endpoint, "https://ap-guangzhou.cls.tencentcs.com");
		assert.equal(cfg.topicId, "topic-1");
		assert.equal(cfg.apiKey, "cls_ik_agentobs");
		assert.equal(cfg.secretId, "AKIDagentobs");
		assert.equal(cfg.secretKey, "secret-agentobs");
		assert.equal(cfg.uin, "1234567890");
		assert.equal(cfg.serviceName, "svc-agentobs");
		assert.deepEqual(cfg.missing, []);
		assert.deepEqual(cfg.warnings, []);
	});

	test("只有 CLS_* 时仍然生效（向后兼容），且不产生冲突告警", () => {
		const cfg = resolveConfig({}, LEGACY);
		assert.equal(cfg.exporter, "cls");
		assert.equal(cfg.endpoint, "https://ap-shanghai.cls.tencentcs.com");
		assert.equal(cfg.topicId, "topic-legacy");
		assert.equal(cfg.apiKey, "cls_ik_legacy");
		assert.deepEqual(cfg.warnings, []);
	});

	test("两者都设置且值不同：AGENTOBS_* 生效，并各告警一次", () => {
		const cfg = resolveConfig({}, { ...FULL, ...LEGACY });
		assert.equal(cfg.exporter, "cls");
		assert.equal(cfg.endpoint, "https://ap-guangzhou.cls.tencentcs.com");
		assert.equal(cfg.topicId, "topic-1");
		assert.equal(cfg.apiKey, "cls_ik_agentobs");
		assert.equal(cfg.warnings.length, 3);
		for (const name of ["AGENTOBS_ENDPOINT", "AGENTOBS_TOPIC_ID", "AGENTOBS_API_KEY"]) {
			assert.ok(
				cfg.warnings.some((w) => w.includes(name) && w.includes(`CLS_${name.slice("AGENTOBS_".length)}`)),
				`应有 ${name} 与旧变量的冲突告警，实际：${JSON.stringify(cfg.warnings)}`,
			);
		}
	});

	test("两者都设置但值相同：取 AGENTOBS_*，不告警", () => {
		const cfg = resolveConfig({}, { ...FULL, CLS_ENDPOINT: FULL.AGENTOBS_ENDPOINT, CLS_TOPIC_ID: FULL.AGENTOBS_TOPIC_ID });
		assert.equal(cfg.endpoint, "https://ap-guangzhou.cls.tencentcs.com");
		assert.deepEqual(cfg.warnings, []);
	});

	test("AGENTOBS_* 为空串时回落到 CLS_*", () => {
		const cfg = resolveConfig({}, { ...LEGACY, AGENTOBS_ENDPOINT: "  ", AGENTOBS_TOPIC_ID: "" });
		assert.equal(cfg.endpoint, "https://ap-shanghai.cls.tencentcs.com");
		assert.equal(cfg.topicId, "topic-legacy");
		assert.deepEqual(cfg.warnings, []);
	});

	test("serviceName：AGENTOBS_SERVICE_NAME > CLS_SERVICE_NAME > OTEL_SERVICE_NAME > 默认值", () => {
		const otel = { OTEL_SERVICE_NAME: "svc-otel" };
		assert.equal(resolveConfig({}, { ...otel, CLS_SERVICE_NAME: "svc-cls" }).serviceName, "svc-cls");
		assert.equal(resolveConfig({}, { ...otel, CLS_SERVICE_NAME: "svc-cls", AGENTOBS_SERVICE_NAME: "svc-agentobs" }).serviceName, "svc-agentobs");
		assert.equal(resolveConfig({}, otel).serviceName, "svc-otel");
		assert.equal(resolveConfig({}, {}).serviceName, "pi-coding-agent");
	});

	test("冲突告警不回显变量值（避免把 key 写进日志）", () => {
		const cfg = resolveConfig({}, { ...FULL, ...LEGACY });
		const text = cfg.warnings.join("\n");
		assert.ok(!text.includes("cls_ik_agentobs"));
		assert.ok(!text.includes("cls_ik_legacy"));
	});

	test("显式 options 仍然优先于两种前缀的环境变量", () => {
		const cfg = resolveConfig({ endpoint: "ap-beijing.cls.tencentcs.com", topicId: "topic-opt" }, { ...FULL, ...LEGACY });
		assert.equal(cfg.endpoint, "https://ap-beijing.cls.tencentcs.com");
		assert.equal(cfg.topicId, "topic-opt");
	});

	test("缺失项提示使用 AGENTOBS_* 名字", () => {
		const cfg = resolveConfig({ exporter: "cls" }, {});
		assert.deepEqual(cfg.missing, ["AGENTOBS_ENDPOINT", "AGENTOBS_TOPIC_ID", "AGENTOBS_API_KEY (or AGENTOBS_SECRET_ID + AGENTOBS_SECRET_KEY, or AGENTOBS_UIN)"]);
	});
});
