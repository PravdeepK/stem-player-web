import { createJobsApi, nodeJobsHandler } from "../../../server/jobs/api";

// One route for the three job endpoints, so they share one Redis client, and
// in `next dev` one in-memory store. The API reads the small JSON bodies
// itself, with its own size cap.
export const config = { api: { bodyParser: false } };

// Vercel sets x-real-ip and x-forwarded-for itself. Anywhere else they could
// be forged to dodge the per-IP limit.
export default nodeJobsHandler(createJobsApi(), { trustProxy: process.env.VERCEL === "1" });
