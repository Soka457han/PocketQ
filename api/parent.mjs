// Vercel function: POST /api/parent. The parent's key is never on the public site, so this always
// answers with the command she would run on her own device.
import { handleParent, json, sameOriginPost, errText } from "../dist/api.bundle.mjs"; // built by `npm run bundle` (see vercel.json)

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "POST only" });
  if (!sameOriginPost(req, "https")) return json(res, 403, { error: "forbidden" });
  try { await handleParent(req, res, { parentMode: false }); } catch (e) { if (!res.headersSent) json(res, 400, { error: errText(e) }); }
}
