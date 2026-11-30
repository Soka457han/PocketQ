// Vercel function: POST /api/relay. Relays a command the parent signed on their own device (web/parent.html).
import { handleRelay, json, sameOriginPost, errText } from "../dist/api.bundle.mjs"; // built by `npm run bundle` (see vercel.json)

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "POST only" });
  if (!sameOriginPost(req, "https")) return json(res, 403, { error: "forbidden" });
  try { await handleRelay(req, res, { publicSite: true }); } catch (e) { if (!res.headersSent) json(res, 400, { error: errText(e) }); }
}
