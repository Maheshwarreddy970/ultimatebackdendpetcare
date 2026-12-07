// Paste your ignore list between the backticks.
// Any format works: one per line, comma separated, with or without a "FinalEmail" header.
// Don't put a backtick or the characters ${ inside the list.
export const IGNORED_EMAILS_PASTE = `
FinalEmail
petrescuexpress@gmail.com
petluxinfo@gmail.com
ashleep1989@gmail.com
`;

export function normalizeEmail(value: unknown): string {
  return String(value ?? '').toLowerCase().trim();
}

