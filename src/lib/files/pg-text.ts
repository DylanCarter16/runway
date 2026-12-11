// Postgres text columns can't hold the NUL character, and JSON with an unpaired UTF-16
// surrogate is rejected too. Both turn up in the text layer of some PDFs (fonts that map a
// glyph to U+0000). Supabase sends rows as JSON, so one such character makes the whole save
// fail with "unsupported Unicode escape sequence". Everything read from a file goes through
// this before it is stored.

const NUL = /\u0000/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** The string with NUL characters removed and unpaired surrogates replaced by U+FFFD. */
export function pgText(s: string): string {
  return s.replace(NUL, '').replace(LONE_SURROGATE, '�');
}

/** pgText for nullable columns. */
export function pgTextOrNull<T extends string | null | undefined>(s: T): T {
  return (typeof s === 'string' ? pgText(s) : s) as T;
}
