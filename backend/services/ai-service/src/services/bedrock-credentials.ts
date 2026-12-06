/**
 * Credential Bedrock cross-account (tuỳ chọn).
 *
 * V2.3A.9/V2.3A.9.2 đã xác nhận, qua kiểm tra trực tiếp trên 5 region, 2 cỡ model, cả hai API Bedrock Runtime và cả dạng ID model trực tiếp lẫn inference-profile, rằng tài khoản AWS của chính Lambda này (191798898985) bị chặn Bedrock ở cấp tài khoản: mọi lời gọi inference thật trả `ValidationException: Operation not allowed`,
 * kể cả với danh tính admin đầy đủ quyền: nên credential role thực thi mặc định mà bedrock.client.ts được xây để dùng độc quyền không thể thành công trên tài khoản này cho tới khi hạn chế cấp tài khoản được gỡ.
 *
 * Một tài khoản AWS khác được xác nhận (kiểm tra trực tiếp) có Nova Pro hoạt động trên đúng inference profile đó. Module này là giải pháp tạm thời có chủ đích cho phép bedrock.client.ts dùng credential của tài khoản kia thay cho chuỗi provider mặc định, mà không đụng tới bất kỳ lời gọi AWS nào khác của Lambda này
 * (secret DB, SQS, Lambda invoke nội bộ đều vẫn dùng role thực thi như trước).
 *
 * Tương ứng ensureDatabaseUrlConfigured() của config/lambda-runtime.ts: resolve một lần mỗi cold start, cache suốt vòng đời môi trường thực thi đóng băng/rã đông, và không bao giờ log chính key: chỉ log rằng credential cross-account đã nạp và lấy từ secret nào.
 *
 * Khi BEDROCK_CREDENTIALS_SECRET_ID không đặt (mặc định), module này không làm gì và bedrock.client.ts rơi về role thực thi như trước: hoàn toàn chỉ thêm vào.
 */
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { logger } from "@gym-coach/shared";

type BedrockCredentialsSecret = {
  accessKeyId: string;
  secretAccessKey: string;
};

/**
 * Tương đương cấu trúc với AwsCredentialIdentity của AWS SDK v3, khai báo cục bộ thay vì import @aws-sdk/types (không phải dependency trực tiếp của package này, chỉ là transitive, mà pnpm strict linking sẽ không resolve).
 */
export type BedrockClientCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
};

let cachedCredentials: BedrockClientCredentials | null | undefined;
let secretsClient: SecretsManagerClient | null = null;

function getSecretsClient(): SecretsManagerClient {
  if (!secretsClient) {
    secretsClient = new SecretsManagerClient({
      region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION,
    });
  }
  return secretsClient;
}

function requiredString(value: unknown, field: keyof BedrockCredentialsSecret): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Bedrock credentials secret is missing required field: ${field}`);
  }
  return value.trim();
}

export function parseBedrockCredentialsSecret(
  secretString: string | undefined,
): BedrockCredentialsSecret {
  if (!secretString) throw new Error("Bedrock credentials secret has no SecretString");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(secretString) as Record<string, unknown>;
  } catch {
    throw new Error("Bedrock credentials secret JSON is invalid");
  }
  return {
    accessKeyId: requiredString(raw.accessKeyId, "accessKeyId"),
    secretAccessKey: requiredString(raw.secretAccessKey, "secretAccessKey"),
  };
}

/**
 * Resolve và cache credential Bedrock cross-account. Trả `undefined` (không phải lỗi) khi BEDROCK_CREDENTIALS_SECRET_ID không đặt, để nơi gọi truyền kết quả thẳng vào new BedrockRuntimeClient({ credentials }) và nhận chuỗi provider mặc định của SDK mỗi khi tính năng này không được cấu hình.
 */
export async function resolveBedrockCredentials(): Promise<BedrockClientCredentials | undefined> {
  if (cachedCredentials !== undefined) return cachedCredentials ?? undefined;

  const secretId = process.env.BEDROCK_CREDENTIALS_SECRET_ID;
  if (!secretId) {
    cachedCredentials = null;
    return undefined;
  }

  const response = await getSecretsClient().send(
    new GetSecretValueCommand({ SecretId: secretId }),
  );
  const secret = parseBedrockCredentialsSecret(response.SecretString);
  cachedCredentials = {
    accessKeyId: secret.accessKeyId,
    secretAccessKey: secret.secretAccessKey,
  };

  logger.info(
    { secretId },
    "Bedrock cross-account credentials loaded from Secrets Manager (account-level Bedrock block stop-gap)",
  );

  return cachedCredentials;
}

/** Chỉ để test: xoá cache cấp module giữa các case. */
export function __resetBedrockCredentialsCacheForTests(): void {
  cachedCredentials = undefined;
  secretsClient = null;
}
