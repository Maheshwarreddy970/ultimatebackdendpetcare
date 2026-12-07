'use server';

import { db } from '@/lib/firebase';
import {
  collection,
  doc,
  documentId,
  getDocs,
  query,
  where,
  writeBatch,
  DocumentReference,
} from 'firebase/firestore';

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export async function rejectLeadsByEmail(rawEmails: string[]) {
  try {
    const emails = Array.from(
      new Set(rawEmails.map((e) => e.trim().toLowerCase()))
    ).filter((e) => e.includes('@'));

    if (emails.length === 0) {
      return { success: false as const, error: 'No valid emails provided.' };
    }

    // 1. Blocklist first, so nothing can re-enter even if a later step fails.
    const now = new Date().toISOString();
    for (const group of chunk(emails, 400)) {
      const batch = writeBatch(db);
      group.forEach((email) =>
        batch.set(
          doc(db, 'rejected_emails', email),
          { email, addedAt: now },
          { merge: true }
        )
      );
      await batch.commit();
    }

    // 2. Find existing leads by document ID (lowercased FinalEmail).
    //    Firestore allows up to 30 values in an 'in' query.
    const leadRefs: DocumentReference[] = [];
    for (const group of chunk(emails, 30)) {
      const snap = await getDocs(
        query(collection(db, 'websites'), where(documentId(), 'in', group))
      );
      snap.docs.forEach((d) => leadRefs.push(d.ref));
    }

    // 3. Delete matching leads entirely.
    for (const group of chunk(leadRefs, 400)) {
      const batch = writeBatch(db);
      group.forEach((ref) => batch.delete(ref));
      await batch.commit();
    }

    return {
      success: true as const,
      uniqueEmails: emails.length,
      leadsDeleted: leadRefs.length,
      notFound: emails.length - leadRefs.length,
    };
  } catch (error: any) {
    console.error('Reject leads error:', error);
    return { success: false as const, error: error.message as string };
  }
}