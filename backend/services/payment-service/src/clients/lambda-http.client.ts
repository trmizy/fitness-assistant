import {
  InvocationType,
  InvokeCommand,
  LambdaClient,
} from "@aws-sdk/client-lambda";

let lambdaClient: LambdaClient | null = null;

function getLambdaClient(): LambdaClient {
  if (!lambdaClient) {
    lambdaClient = new LambdaClient({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
    });
  }
  return lambdaClient;
}

// Gọi một Lambda HTTP (đóng gói như sự kiện API Gateway HTTP v2) và trả { statusCode, body } đã parse JSON. Dùng khi service đích chạy dạng Lambda; payment-service tự xưng
// sourceIp/userAgent riêng để dễ nhận ra trong log của service đích.
export async function invokeHttpLambda(params: {
  functionName: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  queryStringParameters?: Record<string, string>;
  body?: unknown;
}): Promise<{ statusCode: number; body: any }> {
  const query = new URLSearchParams(params.queryStringParameters ?? {}).toString();
  const event = {
    version: "2.0",
    routeKey: `${params.method.toUpperCase()} ${params.path}`,
    rawPath: params.path,
    rawQueryString: query,
    headers: {
      "content-type": "application/json",
      ...(params.headers ?? {}),
    },
    queryStringParameters: params.queryStringParameters,
    requestContext: {
      http: {
        method: params.method.toUpperCase(),
        path: params.path,
        sourceIp: "payment-service",
        userAgent: "payment-service-lambda-invoke",
      },
      requestId: `payment-${Date.now()}`,
    },
    body: params.body === undefined ? undefined : JSON.stringify(params.body),
    isBase64Encoded: false,
  };

  const response = await getLambdaClient().send(
    new InvokeCommand({
      FunctionName: params.functionName,
      InvocationType: InvocationType.RequestResponse,
      Payload: Buffer.from(JSON.stringify(event)),
    }),
  );
  const payload = response.Payload
    ? JSON.parse(Buffer.from(response.Payload).toString("utf-8"))
    : {};
  const statusCode = Number(payload.statusCode ?? response.StatusCode ?? 500);
  const body =
    typeof payload.body === "string" && payload.body
      ? JSON.parse(payload.body)
      : payload.body;
  return { statusCode, body };
}

// Ném lỗi có `status` và `response.{status,data}` (cùng dạng lỗi axios) khi statusCode ngoài 2xx, để code gọi dùng chung một cách bắt lỗi cho cả đường Lambda lẫn HTTP.
export function throwForLambdaHttpError(result: { statusCode: number; body: any }): void {
  if (result.statusCode >= 200 && result.statusCode < 300) return;
  const err: any = new Error(result.body?.error?.message || result.body?.error || `Lambda HTTP call failed with ${result.statusCode}`);
  err.status = result.statusCode;
  err.response = { status: result.statusCode, data: result.body };
  throw err;
}
