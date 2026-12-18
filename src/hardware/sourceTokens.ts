/**
 * The tokens external sources post with (ADR 0033). One per source, shown once
 * when the source is made; core keeps only the hash.
 */
const TOKEN_PREFIX = 'spsrc_'

/** A source's token: 160 random bits behind a prefix that says what it is. */
export function newSourceToken(random: (n: number) => Uint8Array = n => crypto.getRandomValues(new Uint8Array(n))): string {
  return TOKEN_PREFIX + hex(random(20))
}

/** What is stored of a token: its SHA-256. The token is random, so a plain hash can't be guessed back. */
export async function hashToken(token: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))))
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}
