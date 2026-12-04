/**
 * Service-worker routing rules that must never change by accident (DECISIONS D60): every `/api/*`
 * request (sign-in, token refresh, sign-out, sync) goes to the network, never to a cache, so an
 * old auth answer or redirect can never be replayed to a signed-in device. Pure, so it is tested.
 */
export function isNetworkOnly(url: URL, sameOrigin: boolean): boolean {
  return sameOrigin && (url.pathname === "/api" || url.pathname.startsWith("/api/"));
}
