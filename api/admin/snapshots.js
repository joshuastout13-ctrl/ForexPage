import { verifyAdminSession } from "../../lib/adminAuth.js";
import { paginatedRead } from "../../lib/supabase.js";

export default async function handler(req, res) {
  const session = verifyAdminSession(req);
  if (!session) return res.status(401).json({ error: "Unauthorized" });

  if (req.method === "GET") {
    try {
      const data = await paginatedRead("snapshots", {
        orderBy: { column: "created_at", ascending: false }
      });
      return res.status(200).json({ snapshots: data });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  res.status(405).json({ error: "Method not allowed. Snapshots are read-only." });
}
