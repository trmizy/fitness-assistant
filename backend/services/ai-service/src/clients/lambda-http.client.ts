/**
 * Invoke trực tiếp Lambda HTTP của service khác (AWS SDK Invoke) bằng cách đưa cho nó một event API Gateway HTTP API **payload format 2.0** giả lập
 * (cùng dạng chính API Gateway sẽ giao), để app Express của service đích định tuyến y hệt dù lời gọi đến từ internet hay từ Lambda anh em.
 *
 * Tương ứng 1:1 clients/lambda-http.client.ts của payment-service (cùng dạng event, cùng hợp đồng lỗi); cố ý là bản sao song song thay vì package dùng chung:
 * backend/shared hiện không phụ thuộc AWS SDK, và thêm vào đó sẽ kéo SDK vào bundle của mọi service, kể cả những service không bao giờ invoke Lambda.
 *
 * Hợp đồng lỗi: `throwForLambdaHttpError` ném lỗi dạng axios (`err.status`, `err.response.status`, `err.response.data`) để các khối catch viết cho
 * axios chạy nguyên khi một chỗ gọi chuyển từ HTTP sang Lambda invoke.
 */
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

export async function invokeHttpLambda(params: {
  functionName: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  queryStringParameters?: Record<string, string>;
  body?: unknown;
  // Byte thô (vd. ảnh): đi theo event dạng base64 thay vì JSON, header content-type do người gọi đặt.
  rawBody?: Buffer;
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
        sourceIp: "ai-service",
        userAgent: "ai-service-lambda-invoke",
      },
      requestId: `ai-${Date.now()}`,
    },
    body: params.rawBody ? params.rawBody.toString("base64") : params.body === undefined ? undefined : JSON.stringify(params.body),
    isBase64Encoded: !!params.rawBody,
  };

  // Gọi đồng bộ (RequestResponse). Body của response được parse JSON nếu là chuỗi; statusCode lấy từ payload (mặc định StatusCode của invoke, hoặc 500).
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

// Status ngoài 2xx thì ném lỗi dạng axios, message lấy từ body.error.message / body.error nếu có.
export function throwForLambdaHttpError(result: {
  statusCode: number;
  body: any;
}): void {
  if (result.statusCode >= 200 && result.statusCode < 300) return;
  const err: any = new Error(
    result.body?.error?.message ||
      result.body?.error ||
      `Lambda HTTP call failed with ${result.statusCode}`,
  );
  err.status = result.statusCode;
  err.response = { status: result.statusCode, data: result.body };
  throw err;
}
