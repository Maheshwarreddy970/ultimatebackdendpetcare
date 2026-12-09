import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { normalizeEmail } from '@/lib/ignoredEmails';
import { loadIgnoredEmails } from '@/actions/ignoreEmails';

export type EnsureLeadResult =
  | { status: 'ignored'; docId: string }
  | { status: 'exists'; docId: string; data: Record<string, any> }
  | { status: 'created'; docId: string; data: Record<string, any> };

// Ignore list is cached for 60s so a batch of leads doesn't re-read the whole collection every time
let ignoredCache: { at: number; set: Set<string> } | null = null;
async function getIgnored(): Promise<Set<string>> {
  if (!ignoredCache || Date.now() - ignoredCache.at > 60_000) {
    ignoredCache = { at: Date.now(), set: await loadIgnoredEmails() };
  }
  return ignoredCache.set;
}

// Firestore rejects undefined values and empty field names
function cleanRow(row: unknown): Record<string, any> {
  const out: Record<string, any> = {};
  if (!row || typeof row !== 'object' || Array.isArray(row)) return out;
  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
    if (!k.trim() || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

export async function ensureLead(email: string, row?: unknown): Promise<EnsureLeadResult> {
  const docId = normalizeEmail(email);

  // 1. Ignore list
  if ((await getIgnored()).has(docId)) {
    return { status: 'ignored', docId };
  }

  // 2. Already in the database -> leave it untouched
  const ref = doc(db, 'websites', docId);
  const snap = await getDoc(ref);
  if (snap.exists()) {
    return { status: 'exists', docId, data: snap.data() };
  }

  // 3. Not there -> push it exactly like the upload page did
  const data: Record<string, any> = {
    ...cleanRow(row),
    logoStatus: 'pending',
    logoChecked: false
  };
  if (!data.FinalEmail && !data.Email) data.FinalEmail = docId;

  await setDoc(ref, data, { merge: true });
  return { status: 'created', docId, data };
}