import { collection, documentId, getDocs, query, where, writeBatch } from 'firebase/firestore';
import type { DocumentReference } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { extractEmails } from '@/lib/parseEmails';
import { IGNORED_EMAILS_PASTE } from '@/lib/ignoredEmails';

export const IGNORED_EMAILS_COLLECTION = 'ignored_emails';

export function normalizeEmail(value: unknown): string {
  return String(value ?? '').toLowerCase().trim();
}

// Parsed once from the pasted list
const PASTED_EMAILS = extractEmails(IGNORED_EMAILS_PASTE);

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// Everything to ignore: the pasted list plus anything in the ignored_emails collection
export async function loadIgnoredEmails(): Promise<Set<string>> {
  const snap = await getDocs(collection(db, IGNORED_EMAILS_COLLECTION));
  const ignored = new Set<string>(PASTED_EMAILS);
  snap.docs.forEach((d) => ignored.add(normalizeEmail(d.id)));
  return ignored;
}

// Deletes existing leads whose ID is on the ignore list. Returns the number deleted.
export async function deleteIgnoredLeads(ignored: Set<string>): Promise<number> {
  const refs: DocumentReference[] = [];

  // Firestore allows up to 30 values in an 'in' query
  for (const group of chunk(Array.from(ignored), 30)) {
    const snap = await getDocs(
      query(collection(db, 'websites'), where(documentId(), 'in', group))
    );
    snap.docs.forEach((d) => refs.push(d.ref));
  }

  for (const group of chunk(refs, 400)) {
    const batch = writeBatch(db);
    group.forEach((ref) => batch.delete(ref));
    await batch.commit();
  }

  return refs.length;
}