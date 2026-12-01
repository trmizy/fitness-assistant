import { AxiosError } from "axios";

/**
 * requestService (service-lambda.client.ts) throws an AxiosError over HTTP (local), but on AWS (Lambda invoke) it
 * throws a plain Error shaped like one: `err.response.status/data` (lambda-http.client.ts throwForLambdaHttpError).
 * Checking only `instanceof AxiosError` sent every downstream 4xx on AWS to next(err) -> a generic 500 "An unexpected
 * error occurred" (2026-12-01: fitness-service's 409 on AI-plan save). Returns the same status/data as before for a
 * real AxiosError (500 when it has no response), and null for anything that is not an upstream HTTP error.
 */
export function upstreamHttpError(err: unknown): { status: number; data: any } | null {
  if (err instanceof AxiosError) return { status: err.response?.status || 500, data: err.response?.data };
  const response = (err as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  if (response && typeof response.status === "number") return { status: response.status, data: response.data };
  return null;
}
