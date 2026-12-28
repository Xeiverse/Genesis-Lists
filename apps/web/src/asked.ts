/**
 * Somebody who has to sign in first comes back to the question that a program
 * asked. It is kept for this tab only, so that it also survives signing in on
 * the page of an identity provider.
 */
const KEY = "asked";
const KEPT_MS = 10 * 60 * 1000;

export function keepAsked(search: string) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ search, at: Date.now() }));
  } catch {
    // Without storage the person opens the page again after signing in.
  }
}

/** The page to go back to, once. */
export function takeAsked(): string | null {
  try {
    const kept = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    if (!kept) return null;
    const { search, at } = JSON.parse(kept) as { search: string; at: number };
    if (!search.startsWith("?") || Date.now() - at > KEPT_MS) return null;
    return `/connect${search}`;
  } catch {
    return null;
  }
}
