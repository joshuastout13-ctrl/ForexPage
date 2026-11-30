import { verifyAdminSession } from "../../../lib/adminAuth.js";

const RETIRED_ERROR_MESSAGE =
  "RECALCULATE_ALL_RETIRED: Legacy global recalculation has been permanently retired. Use Monthly Accounting Preview and Finalize instead.";

export default async function handler(req, res) {
  if (typeof res?.setHeader === "function") {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  }

  const session = verifyAdminSession(req);
  if (!session) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  return res.status(410).json({
    error: RETIRED_ERROR_MESSAGE,
    code: "RECALCULATE_ALL_RETIRED"
  });
}
