/**
 * Opens a payment gateway's checkout page: navigate the tab to the gateway; the gateway's
 * own redirect (`${FRONTEND_URL}/client/payments/result`) brings the user back.
 *
 * Nothing the return URL says is treated as proof of payment. `?success=true` is just text
 * anyone can produce. The ONLY thing that decides whether a payment happened is the
 * server's own answer — PaymentResultPage always calls `POST /me/payments/:id/sync` and
 * shows success only if the server says PAID. The gateway webhook remains the single source
 * of truth, exactly as the backend already assumes.
 */
export function openPaymentGateway(url: string): void {
  window.location.href = url;
}
