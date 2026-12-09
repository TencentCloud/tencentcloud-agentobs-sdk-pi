/**
 * tencentcloud-cls-sdk-js 的 API Key 鉴权（与 tencentcloud-agentobs-sdk-dsh 0.1.1 同一实现）。
 *
 * CLS 的 /structuredlog 接受 x-cls-apikey 请求头，但 SDK 1.1.1 只支持签名和 UIN 弱鉴权。
 * protobuf 编码、体积校验、重试仍由 SDK 的 PutLogs 完成，这里只替换其私有发送步骤 sendLogs。
 * sendLogs 不是公开 API，因此 package.json 锁定 SDK 1.1.1，升级时必须回归这条路径。
 */
import { deflateRawSync } from "node:zlib";
import axios from "axios";

/** 与 SDK 的 HTTP_SEND_TIME_OUT 一致 */
const SEND_TIMEOUT_MS = 60_000;

/** 由 axios 根据 URL 和请求体计算，转发 SDK 的值反而会错 */
const TRANSPORT_MANAGED_HEADERS = new Set(["host", "content-length"]);

/** 满足 SDK 构造函数的占位 UIN；sendLogs 被替换后不会发出 */
export const API_KEY_PLACEHOLDER_UIN = "0";

type SendLogs = (
	method: string,
	resourceUri: string,
	urlParameter: unknown,
	headParameter: Map<string, string>,
	body: Uint8Array,
	topic: string,
) => Promise<{ status: number; headers: Record<string, string>; data: string }>;

/** 本模块依赖的 AsyncClient 内部字段 */
export interface ApiKeyCapableClient {
	httpType: string;
	hostName: string;
	userAgent: string;
	sendLogs: SendLogs;
}

/**
 * 把 client 的发送步骤替换为 API Key 鉴权。
 *
 * 与 SDK 自带传输一样走 axios：遵循 HTTP(S)_PROXY；非 2xx 以 error.response.status 的形式 reject，
 * 这正是 PutLogs 判断的依据——401/404/413 立即停止，其余失败照常进入 SDK 的重试循环。
 */
export function useApiKeyAuth(client: ApiKeyCapableClient, apiKey: string): void {
	client.sendLogs = async (_method, resourceUri, _urlParameter, headParameter, body, topic) => {
		const headers: Record<string, string> = {};
		headParameter.forEach((value, key) => {
			if (!TRANSPORT_MANAGED_HEADERS.has(key.toLowerCase())) headers[key] = value;
		});
		headers["User-Agent"] = client.userAgent;
		// 必须与下面实际使用的压缩算法一致，否则 CLS 拒绝请求体
		headers["x-cls-compress-type"] = "deflate";
		headers["x-cls-apikey"] = apiKey;

		const res = await axios.post<string>(
			`${client.httpType}${client.hostName}${resourceUri}?topic_id=${encodeURIComponent(topic)}`,
			deflateRawSync(body),
			{ headers, timeout: SEND_TIMEOUT_MS, responseType: "text" },
		);
		return {
			status: res.status,
			headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])),
			data: res.data,
		};
	};
}
