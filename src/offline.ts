// Errors that mean "no way to the internet", in a sentence with what to do. No server imports: the panel's page looks for
// the advice, to say it above the rows (web/src/lib/runText.ts).

export const CHECK_NET = "Check the internet connection";

const NO_NAME =
  /no such host|server misbehaving|ENOTFOUND|EAI_AGAIN|getaddrinfo|name resolution|name or service not known|lookup \S+( on \S+)?: .*(timeout|refused|unreachable)/i;
const NO_WAY =
  /fetch failed|network is unreachable|no route to host|connection (refused|reset|timed out)|i\/o timeout|TLS handshake timeout|deadline exceeded|Client\.Timeout|unexpected EOF|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT/i;

/** What an error's words say about the way to the internet: no address for the name, no connection, or nothing. */
export const netProblem = (message: string): "name" | "connection" | undefined =>
  NO_NAME.test(message) ? "name" : NO_WAY.test(message) ? "connection" : undefined;

/** The registry of an image, as a person knows it. */
export function registryOf(ref: string): string {
  const first = ref.includes("/") ? (ref.split("/")[0] ?? "") : "";
  return /[.:]/.test(first) ? first : "Docker Hub";
}

/** Why an image could not be loaded, before Docker's own words. Nothing for what those already say well enough. */
export function pullProblem(ref: string, message: string): string | undefined {
  if (/no space left/i.test(message))
    return "The disk where Docker keeps its images is full. Make room there, then run Apply again.";
  const net = netProblem(message);
  const from = registryOf(ref);
  if (net === "name")
    return `Docker could not look up the address of ${from} (DNS). ${CHECK_NET} and the DNS server of the computer Loge runs on, then run Apply again.`;
  if (net)
    return `Docker got no connection to ${from}. ${CHECK_NET} of the computer Loge runs on, then run Apply again. If other pages open, ${from} may be down for the moment.`;
  return undefined;
}
