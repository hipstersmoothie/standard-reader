/* eslint-disable no-console -- this script's whole output is its console report */
/**
 * Judge every account that is due, rather than the hourly sweep's capped batch.
 * For the first run after deploy; the sweep keeps up on its own from there.
 *
 *   pnpm backfill:spam [--limit=N]
 *
 * Writes `publisher_spam`. Needs `JEV_API_KEY`. Safe to stop and re-run.
 */
import { recomputePublisherSpam } from "../src/server/ingest/recompute-spam.ts";

const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const limit = limitArg ? Number(limitArg.slice("--limit=".length)) : 100_000;

const summary = await recomputePublisherSpam({
  limit,
  onProgress: ({ judged, flagged, failures }) => {
    console.log(`judged ${judged}, flagged ${flagged}, failed ${failures}`);
  },
});
console.log(summary);

// eslint-disable-next-line unicorn/no-process-exit
process.exit(0);
/* eslint-enable no-console */
