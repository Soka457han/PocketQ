// Vercel function: GET /api/state. See api.mjs.
import { handleState, json, errText } from "../dist/api.bundle.mjs"; // built by `npm run bundle` (see vercel.json)

export default async function handler(req, res) {
  if (req.method !== "GET") return json(res, 405, { error: "GET only" });
  try { await handleState(res, { parentMode: false }); } catch (e) { if (!res.headersSent) json(res, 500, { error: errText(e) }); }
}
