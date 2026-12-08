import { ApifyClient } from "apify-client";

const APIFY_TOKENS = [
  process.env.APIFY_TOKEN_1,
  process.env.APIFY_TOKEN_2,
  process.env.APIFY_TOKEN_3,
  process.env.APIFY_TOKEN_4,
  process.env.APIFY_TOKEN_5,
  process.env.APIFY_TOKEN_6,
  process.env.APIFY_TOKEN_7,
  process.env.APIFY_TOKEN_8,
  process.env.APIFY_TOKEN_9,
  process.env.APIFY_TOKEN_10,
  process.env.APIFY_TOKEN_11,
  process.env.APIFY_TOKEN_12,
].filter(Boolean) as string[];

let currentApifyIndex = 0;

// Runs one Apify actor and returns its dataset items. Rotates to the next token when a run fails.
export async function runApify(actorId: string, input: Record<string, unknown>): Promise<any[]> {
  if (APIFY_TOKENS.length === 0) {
    throw new Error("No APIFY_TOKEN_* environment variables are set");
  }

  let attempts = 0;
  while (attempts < APIFY_TOKENS.length) {
    try {
      const client = new ApifyClient({ token: APIFY_TOKENS[currentApifyIndex] });
      const run = await client.actor(actorId).call(input);
      if (run.status !== "SUCCEEDED") {
        throw new Error(`${actorId} finished with status ${run.status}`);
      }
      const { items } = await client.dataset(run.defaultDatasetId).listItems();
      return items ?? [];
    } catch (err: any) {
      console.error(`[apify] ${actorId} failed on token ${currentApifyIndex + 1}:`, err?.message);
      currentApifyIndex = (currentApifyIndex + 1) % APIFY_TOKENS.length;
      attempts++;
    }
  }
  return [];
}