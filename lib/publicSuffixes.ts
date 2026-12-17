import { getDomain } from "tldts";

// The PSL covers country rules, exceptions and private hosts. Keep the existing
// tenant boundaries for publishing services that do not register with the PSL.
const policy = {
  allowPrivateDomains: true,
  extractHostname: false,
  extraSuffixes: { private: ["glitch.me", "medium.com", "neocities.org", "substack.com", "tumblr.com", "wordpress.com"] },
};

function normalize(host: string): string {
  return host.trim().toLowerCase().replace(/\.+$/, "");
}

/** Browser hostnames only. IPs, single labels and suffixes stand on their own. */
export function registrableDomain(host: string): string {
  const name = normalize(host);
  if (/^[\d.]+$/.test(name) || /[:\/?#@\s]/.test(name)) return name;
  return getDomain(name, policy) ?? name;
}

/** www aliases a site only when it is below the registration boundary. */
export function siteHost(host: string): string {
  const name = normalize(host);
  return name.startsWith("www.") && registrableDomain(name) !== name ? name.slice(4) : name;
}
