/**
 * Which installable app a host serves: `local.<vanity>` is "KenNook Local"
 * (home network only), everything else is the regular "KenNook". Server-safe
 * (takes the Host header), so the manifest and root layout can both use it.
 */
export function isLocalAppHost(host: string | null | undefined): boolean {
  return !!host && host.toLowerCase().startsWith('local.');
}
