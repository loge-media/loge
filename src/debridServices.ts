// The debrid services Loge can check (src/debrid.ts) and rdt-client can download through, with the pages a newcomer needs.
// No server imports: the panel's web build reads this file, too. The links are the services' own pages. AIOStreams'
// catalog has links as well, but its sign-up links carry referral codes, and Loge earns nothing for anybody here.
export interface DebridService {
  id: string;
  name: string;
  signUpUrl: string | null;
  /** the page that shows the account's API key */
  keyUrl: string | null;
  /** Loge was run with an account there. Says nothing about how good the service is. */
  tested: boolean;
}

export const DEBRID_SERVICES: DebridService[] = [
  {
    id: "realdebrid",
    name: "Real-Debrid",
    signUpUrl: "https://real-debrid.com/",
    keyUrl: "https://real-debrid.com/apitoken",
    tested: false,
  },
  {
    id: "alldebrid",
    name: "AllDebrid",
    signUpUrl: "https://alldebrid.com/register",
    keyUrl: "https://alldebrid.com/apikeys",
    tested: false,
  },
  {
    id: "premiumize",
    name: "Premiumize",
    signUpUrl: "https://www.premiumize.me/register",
    keyUrl: "https://www.premiumize.me/account",
    tested: false,
  },
  {
    id: "torbox",
    name: "TorBox",
    signUpUrl: "https://torbox.app/subscription",
    keyUrl: "https://torbox.app/settings",
    tested: true,
  },
  {
    id: "debridlink",
    name: "Debrid-Link",
    signUpUrl: "https://debrid-link.com/",
    keyUrl: "https://debrid-link.com/webapp/apikey",
    tested: false,
  },
];

const firstUrl = (md?: string) => md?.match(/\((https?:\/\/[^)\s]+)\)/)?.[1] ?? null;

/** The service's front page: a referral code can sit in any later part of a sign-up link, the path too. */
const withoutReferral = (link: string | null) => (link && URL.canParse(link) ? `${new URL(link).origin}/` : null);

/** A service from AIOStreams' catalog, with Loge's own links where it has them. */
export function debridService(
  id: string,
  def: { name?: string; signUpText?: string; credentials?: { description?: string }[] } | undefined,
): DebridService {
  const own = DEBRID_SERVICES.find((s) => s.id === id);
  return {
    id,
    name: def?.name ?? own?.name ?? id,
    signUpUrl: own ? own.signUpUrl : withoutReferral(firstUrl(def?.signUpText)),
    keyUrl: own ? own.keyUrl : firstUrl(def?.credentials?.[0]?.description),
    tested: own?.tested ?? false,
  };
}
