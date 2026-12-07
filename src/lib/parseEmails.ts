const EMAIL_PATTERN = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

export function extractEmails(raw: string): string[] {
  const matches = raw.match(EMAIL_PATTERN) ?? [];
  return Array.from(new Set(matches.map((e) => e.toLowerCase())));
}