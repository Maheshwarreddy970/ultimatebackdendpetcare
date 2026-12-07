'use client';

import { useState } from 'react';
import { db } from '@/lib/firebase';
import { doc, writeBatch } from 'firebase/firestore';
import Papa from 'papaparse';
import { normalizeEmail } from '@/lib/ignoredEmails';
import { deleteIgnoredLeads, loadIgnoredEmails } from '@/actions/ignoreEmails';

export default function PushDataPage() {
  const [loading, setLoading] = useState(false);
  const [log, setLog] = useState<string[]>([]);

  const addLog = (msg: string) => setLog((prev) => [...prev, msg]);

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    setLoading(true);
    setLog([`File selected: ${file.name}. Parsing...`]);

    try {
      const text = await file.text();
      let data: any[] = [];

      if (file.name.endsWith('.json')) {
        data = JSON.parse(text);
      } else if (file.name.endsWith('.csv')) {
        data = Papa.parse(text, { header: true, skipEmptyLines: true }).data;
      } else {
        throw new Error('Invalid file type. Please upload a .json or .csv file.');
      }

      if (!Array.isArray(data) || data.length === 0) {
        throw new Error('File is empty or not formatted correctly.');
      }

      addLog(`Found ${data.length} records. Applying ignore list...`);

      const ignored = await loadIgnoredEmails();

      // Ignored rows are dropped here, before any write
      const toUpload = data.filter((item) => {
        const emails = [normalizeEmail(item.FinalEmail), normalizeEmail(item.Email)];
        return !emails.some((e) => e && ignored.has(e));
      });
      const skipped = data.length - toUpload.length;
      addLog(`Ignore list: ${ignored.size} emails. Skipping ${skipped} records.`);

      // Remove any leads already in the database that are on the ignore list
      const removed = await deleteIgnoredLeads(ignored);
      if (removed > 0) addLog(`Deleted ${removed} existing leads on the ignore list.`);

      if (toUpload.length === 0) {
        addLog('✅ Nothing to upload. Every record was ignored.');
        return;
      }

      const CHUNK_SIZE = 500;
      let processedCount = 0;

      for (let i = 0; i < toUpload.length; i += CHUNK_SIZE) {
        const chunk = toUpload.slice(i, i + CHUNK_SIZE);
        const batch = writeBatch(db);

        chunk.forEach((item, index) => {
          const docId =
            normalizeEmail(item.FinalEmail) ||
            normalizeEmail(item.Email) ||
            `no_email_${Date.now()}_${i + index}`;

          batch.set(
            doc(db, 'websites', docId),
            { ...item, logoStatus: 'pending', logoChecked: false },
            { merge: true }
          );
        });

        await batch.commit();
        processedCount += chunk.length;
        addLog(`Uploaded ${processedCount} / ${toUpload.length} leads...`);
      }

      addLog(`✅ Upload complete. ${processedCount} uploaded, ${skipped} ignored.`);
    } catch (error: any) {
      console.error(error);
      addLog(`❌ Error: ${error.message}`);
    } finally {
      setLoading(false);
      event.target.value = '';
    }
  };

  return (
    <main className="min-h-screen flex flex-col items-center py-12 px-4">
      <h1 className="text-3xl font-bold mb-2">Database Uploader</h1>
      <p className="text-gray-500 mb-8">Upload your CSV or JSON output. Ignored emails are skipped.</p>

      <div className="w-full max-w-2xl bg-white border-2 border-dashed border-gray-300 rounded-xl p-12 text-center relative hover:bg-gray-50 transition-colors shadow-sm">
        <input
          type="file"
          accept=".json,.csv"
          onChange={handleFileUpload}
          disabled={loading}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed"
        />
        <div className="pointer-events-none">
          <p className="text-lg font-medium text-gray-700">Drag & Drop your CSV or JSON file here</p>
          <p className="text-sm text-gray-400 mt-2">or click to browse</p>
        </div>
      </div>

      <div className="w-full max-w-2xl mt-8 bg-gray-900 text-green-400 p-4 rounded-lg font-mono text-sm h-64 overflow-y-auto shadow-inner">
        {log.length === 0 ? 'Waiting for file...' : log.map((msg, i) => <div key={i} className="mb-1">{msg}</div>)}
      </div>
    </main>
  );
}