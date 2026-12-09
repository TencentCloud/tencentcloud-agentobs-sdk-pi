# Changelog

## 0.1.1

- 支持 CLS API Key 鉴权（`apiKey` / `CLS_API_KEY`），请求只带 `x-cls-apikey` 头。多种凭证同时配置时优先级为 API Key > SecretId/SecretKey > UIN。
  - `cls` 直传：`tencentcloud-cls-sdk-js` 1.1.1 尚不支持 API Key，复用其 protobuf 编码、体积校验与重试，仅替换发送步骤（SDK 内部方法 `sendLogs`），与 `tencentcloud-agentobs-sdk-dsh` 0.1.1 同一实现。为此 SDK 依赖锁定为 `1.1.1`，升级时需回归该路径；发送走 axios，遵循 `HTTP_PROXY` / `HTTPS_PROXY`。
  - `otlp` 导出器：接入点是 CLS 官方域名时自动补 `x-cls-apikey` 与 `topic_id` 请求头；发往其他 Collector 时不带 key 并告警；显式配置的同名头不覆盖。
  - 只允许可打印 ASCII（不含空白），否则启动时告警并降级为 `none`，不会静默回退到其他鉴权方式。
- 修复：CLS 返回 404（如主题不存在）/ 413 时，SDK 直接返回响应而不抛错，丢失的批次此前被计为已发送且无告警；现在计为失败并告警。
- 失败日志能解析出 400/403/429/5xx 等状态码（此前为 `unknown`）；401 / 403 提示检查凭证。
- `npm run verify:real` / `verify:harness` 支持 `CLS_API_KEY`：只用 API Key 上报，secret 仅用于回查。

## 0.1.0

首个版本，适配 `@earendil-works/pi-coding-agent` 1.3.0。

- 5 层 span 模型（entry → agent → step → chat / tool），CLS schema 与 `tencentcloud-agentobs-sdk-dsh` 0.1.0 一致，通过 `tencentcloud-cls-sdk-js` 直传。
- 新增 `otlp` 导出器：基于官方 `@opentelemetry/exporter-trace-otlp-proto` / `-otlp-http` 0.301 + `sdk-trace` 3.1 的 `BatchSpanProcessor`；默认 OTLP/HTTP protobuf，可用 `otlpProtocol` / `OTEL_EXPORTER_OTLP_(TRACES_)PROTOCOL` 切到 `http/json`，`grpc` 告警并降级；支持 `OTEL_TRACES_EXPORTER`、`OTEL_EXPORTER_OTLP_*` 标准环境变量；OTel 依赖按需懒加载。
- 正确处理 Pi agent 级自动重试（一个 entry 多个 attempt）、provider 级重试、HTTP 错误（无 `after_provider_response`）、abort、并行工具、prompt cache 预热请求（不建 span）。
- usage 还原：`input_tokens = input + cacheRead + cacheWrite`。
- 可选 W3C `traceparent` 注入（默认关闭）。
- 同一进程内多次加载自动去重；按导出目标共享上报队列。
- CLS 接入点不写协议时默认 HTTPS（dsh 0.1.0 会剥掉协议，导致 CLS SDK 回落到明文 HTTP）。
- 支持 `pi install npm:` / `pi -e` / SDK `extensionFactories` 三种接入方式。
