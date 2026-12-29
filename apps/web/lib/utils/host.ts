/**
 * The platform host (admin portal, marketing/sign-up) vs a company's own subdomain.
 * Company hosts keep their branded sign-in with no sign-up link.
 */
export function isPlatformHost(host: string): boolean {
  const h = host.split(":")[0].toLowerCase();
  const first = h.split(".")[0];
  return !h.includes(".") || h.endsWith("localhost") || ["admin", "www", "app"].includes(first) || h === "xfinance.ng";
}
