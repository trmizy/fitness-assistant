import axios from "axios";
import { invokeHttpLambda, throwForLambdaHttpError } from "./lambda-http.client";

// Client gọi user-service. Có USER_LAMBDA_NAME (chạy trên AWS) thì gọi thẳng Lambda, không thì gọi HTTP tới USER_SERVICE_URL;
// các lời gọi HTTP có timeout 3 giây.
const USER_SERVICE_URL = process.env.USER_SERVICE_URL || "http://localhost:3004";

// Hỏi user-service hai user có được chat với nhau không (endpoint nội bộ, xác thực bằng x-service-secret)
export async function getChatEligibility(params: {
  fromUserId: string;
  toUserId: string;
  internalSecret: string;
}): Promise<any> {
  const headers = { "x-service-secret": params.internalSecret };
  const queryStringParameters = {
    fromUserId: params.fromUserId,
    toUserId: params.toUserId,
  };
  const functionName = process.env.USER_LAMBDA_NAME;

  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "GET",
      path: "/internal/chat-eligibility",
      headers,
      queryStringParameters,
    });
    throwForLambdaHttpError(result);
    return result.body;
  }

  const { data } = await axios.get(`${USER_SERVICE_URL}/internal/chat-eligibility`, {
    params: queryStringParameters,
    headers,
    timeout: 3000,
  });
  return data;
}

// Kiểm tra quan hệ/trạng thái tài khoản của hai user, dùng chính token của người gọi nên user-service cũng xác thực lại token đó
export async function checkRelationship(params: {
  userAId: string;
  userBId: string;
  authToken: string;
}): Promise<any> {
  const headers = { Authorization: `Bearer ${params.authToken}` };
  const queryStringParameters = {
    userAId: params.userAId,
    userBId: params.userBId,
  };
  const functionName = process.env.USER_LAMBDA_NAME;

  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "GET",
      path: "/contracts/check-relationship",
      headers,
      queryStringParameters,
    });
    throwForLambdaHttpError(result);
    return result.body;
  }

  const { data } = await axios.get(`${USER_SERVICE_URL}/contracts/check-relationship`, {
    params: queryStringParameters,
    headers,
    timeout: 3000,
  });
  return data;
}

// Lấy buổi tập (coaching session), cũng dùng token của người gọi
export async function getSession(coachingSessionId: string, authToken: string): Promise<any> {
  const headers = { Authorization: `Bearer ${authToken}` };
  const functionName = process.env.USER_LAMBDA_NAME;

  if (functionName) {
    const result = await invokeHttpLambda({
      functionName,
      method: "GET",
      path: `/sessions/${encodeURIComponent(coachingSessionId)}`,
      headers,
    });
    throwForLambdaHttpError(result);
    return result.body;
  }

  const { data } = await axios.get(
    `${USER_SERVICE_URL}/sessions/${encodeURIComponent(coachingSessionId)}`,
    { headers, timeout: 3000 },
  );
  return data;
}

/**
 * Nhờ user-service gửi push điện thoại (không tạo dòng notifications). Bên gọi coi như bắn rồi quên;
 * lỗi do bên gọi tự nuốt.
 */
export async function sendPush(
  payload: {
    userId: string;
    title: string;
    body: string;
    kind: "CALL" | "CHAT";
    link?: string;
    data?: Record<string, string>;
    tag?: string;
    ttlSeconds?: number;
  },
  internalSecret: string,
): Promise<void> {
  const headers = { "x-service-secret": internalSecret };
  const functionName = process.env.USER_LAMBDA_NAME;
  if (functionName) {
    const result = await invokeHttpLambda({ functionName, method: "POST", path: "/internal/push", headers, body: payload });
    throwForLambdaHttpError(result);
    return;
  }
  await axios.post(`${USER_SERVICE_URL}/internal/push`, payload, { headers, timeout: 3000 });
}
