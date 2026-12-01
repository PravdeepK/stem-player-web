import { createJobsApi, nodeJobsHandler } from "../../../server/jobs/api";

// One route for the three job endpoints, so they share one Redis client, and
// in `next dev` one in-memory store. The API reads the small JSON bodies
// itself, capped at 1 KB. No call waits on audio, so 10 s is plenty, and
// Vercel's default would let a hung request run for minutes.
export const config = { api: { bodyParser: false }, maxDuration: 10 };

// Vercel sets x-real-ip and x-forwarded-for itself. Anywhere else they could
// be forged to dodge the per-IP limit.
export default nodeJobsHandler(createJobsApi(), { trustProxy: process.env.VERCEL === "1" });
