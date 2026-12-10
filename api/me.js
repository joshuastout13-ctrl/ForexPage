import { parseCookies, verifySession } from "../lib/auth.js";
import { buildInvestorDashboard } from "../lib/dashboard.js";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  try {
    const cookies = parseCookies(req);
    const session = verifySession(cookies.scff_session);

    if (!session?.investorId) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }

    if (session.forcePasswordChange) {
      res.status(200).json({ forcePasswordChange: true });
      return;
    }

    const rawYear = req.query?.year;
    let dashboardOptions = {};
    if (rawYear !== undefined && rawYear !== null && String(rawYear).trim() !== "") {
      const parsedYear = Number(rawYear);
      if (!Number.isInteger(parsedYear) || parsedYear < 2020 || parsedYear > 2100) {
        res.status(400).json({ error: "Invalid year parameter" });
        return;
      }
      dashboardOptions = { year: parsedYear };
    }

    const data = await buildInvestorDashboard(session.investorId, null, dashboardOptions);

    if (data.investor && (data.investor.force_password_change || data.investor.forcePasswordChange)) {
      res.status(200).json({ forcePasswordChange: true });
      return;
    }

    res.status(200).json(data);
  } catch (error) {
    const status = error.status || 500;
    res.status(status).json({ error: error.message || "Failed to load dashboard" });
  }
}
