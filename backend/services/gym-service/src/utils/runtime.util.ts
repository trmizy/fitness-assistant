/**
 * Phát hiện process hiện tại có phải môi trường thực thi AWS Lambda thật hay không, khác với dev local hay container
 * Docker. Phản chiếu đúng `runtime.util.ts` của user-service (xem doc của nó về lý do không dựa vào `NODE_ENV`) — nhân
 * đôi thay vì kéo vào `@gym-coach/shared` để khỏi đụng một package mà mọi service khác phụ thuộc, chỉ vì một tiện ích
 * hai dòng.
 */
export function isLambdaRuntime(): boolean {
  return !!process.env.AWS_LAMBDA_FUNCTION_NAME;
}
