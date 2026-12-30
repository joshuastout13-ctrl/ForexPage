import { supabase } from "../../lib/supabase.js";
import { CONFIG } from "../../lib/config.js";
import { fetchMyfxbookMonthlyAnalysisReturn } from "../../lib/myfxbook.js";
import { loadAccountingData } from "../../lib/paginated-read.js";
import { verifyAdminSession } from "../../lib/adminAuth.js";
import { getFundAccountingDate, evaluateMonthState, MonthState } from "../../lib/month-state.js";
import { dispatchAdministratorAlert } from "../../lib/financial-alert-dispatcher.js";
import { executePeriodFinalizationWorkflow } from "../admin/accounting/finalize/index.js";

function isQualifiedMyfxbookSource(source) {
  const s = String(source || "").trim().toUpperCase();
  return s.includes("MYFXBOOK") || s === "MYFXBOOK_COMPLETED_MONTH";
}

/**
 * Vercel Cron / Scheduled Month-End Close Endpoint
 *
 * Triggered on the 1st of each month (`0 10 1 * *`) after Myfxbook daily sync
 * settles in America/Los_Angeles.
 * - Fails closed on missing return, non-settled period, or flagged preview anomalies.
 * - When AUTO_MONTH_END_CLOSE_ENABLED !== "true" or ACCOUNTING_FINALIZATION_ENABLED !== "true",
 *   runs in SHADOW_PREVIEW_ONLY mode (zero writes) and dispatches a P2 readiness alert.
 * - When both flags are "true", freezes verified Myfxbook return (if not already locked) and
 *   executes atomic finalization via finalize_monthly_accounting_v2.
 */
export default async function handler(req, res, deps = {}) {
  const authHeader = req.headers?.authorization;
  const isVercelCron = req.headers?.["x-vercel-cron"] === "1";
  const cronSecret = process.env.CRON_SECRET;
  const isSecretMatch = Boolean(cronSecret && authHeader === `Bearer ${cronSecret}`);
  const adminSession = verifyAdminSession(req);

  if (!isVercelCron && !isSecretMatch && !adminSession) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const db = deps.supabase || supabase;
  if (!db) {
    return res.status(503).json({ error: "DATABASE_UNAVAILABLE" });
  }

  const accountingDataLoader = deps.loadAccountingData || loadAccountingData;
  const alertDispatcher = deps.dispatchAdministratorAlert || dispatchAdministratorAlert;
  const monthlyAnalysisFetcher = deps.fetchMonthlyAnalysisReturn || fetchMyfxbookMonthlyAnalysisReturn;

  try {
    // Dependency-injected simulation clock only; ignore HTTP query/body overrides.
    const asOfDate = deps.asOfDate ?? null;
    const fundDate = getFundAccountingDate(asOfDate);

    const reqYear = req.query?.year ?? req.body?.year;
    const reqMonth = req.query?.month ?? req.body?.month;

    const targetMonth = reqMonth
      ? Number(reqMonth)
      : (fundDate.monthNumber === 1 ? 12 : fundDate.monthNumber - 1);
    const targetYear = reqYear
      ? Number(reqYear)
      : (fundDate.monthNumber === 1 ? fundDate.year - 1 : fundDate.year);

    if (!Number.isInteger(targetYear) || !Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
      return res.status(400).json({ error: "INVALID_PERIOD", message: "Invalid target year or month." });
    }

    const monthState = evaluateMonthState(targetYear, targetMonth, asOfDate);
    if (monthState !== MonthState.HISTORICAL_SETTLED) {
      return res.status(422).json({
        error: "PERIOD_NOT_HISTORICAL_SETTLED",
        message: `Refusing auto-close for ${targetYear}-${String(targetMonth).padStart(2, "0")}: period state is ${monthState}.`
      });
    }

    // 1. Idempotency check against accounting_periods
    const { data: existingPeriods, error: apErr } = await db
      .from("accounting_periods")
      .select("id,year,month_number,status")
      .eq("year", targetYear)
      .eq("month_number", targetMonth);
    if (apErr) throw apErr;

    const alreadyFinalized = (existingPeriods || []).some(
      (p) => String(p.status || "").trim().toUpperCase() === "FINALIZED"
    );
    if (alreadyFinalized) {
      return res.status(200).json({
        success: true,
        skipped: true,
        reason: "ALREADY_FINALIZED",
        targetYear,
        targetMonth
      });
    }

    // 2. Fetch completed month return row
    const { data: retRows, error: retErr } = await db
      .from("monthly_returns")
      .select("*")
      .eq("year", targetYear)
      .eq("month_number", targetMonth);
    if (retErr) throw retErr;

    const retRow = retRows?.[0] || null;
    const autoCloseEnabled = process.env.AUTO_MONTH_END_CLOSE_ENABLED !== "false";
    const finalizationEnabled = process.env.ACCOUNTING_FINALIZATION_ENABLED !== "false";
    const freezeEnabled = process.env.ACCOUNTING_RETURN_FREEZE_ENABLED !== "false";
    const isReturnLocked = Boolean(retRow && (retRow.locked === true || String(retRow.locked).toLowerCase() === "true"));
    const isManualOverride = Boolean(
      retRow && (
        String(retRow.source || "").trim().toLowerCase() === "manual" ||
        retRow.is_override === true ||
        String(retRow.is_override).toLowerCase() === "true"
      )
    );
    const hasNumericStoredReturn = Boolean(
      retRow &&
      retRow.gross_return_pct !== null &&
      retRow.gross_return_pct !== undefined &&
      !isNaN(Number(retRow.gross_return_pct))
    );

    let resolvedGrossReturnPct = null;
    let monthlyAnalysisVerification = { checked: false, reason: "OFFLINE_NO_SCRAPER_TOKEN" };

    // Case 1: Already locked return or explicit admin manual override
    if (isReturnLocked || isManualOverride) {
      if (!hasNumericStoredReturn) {
        await alertDispatcher({
          severity: "P0",
          subject: `[4XTRACK] Month-End Close Blocked: Missing Return for ${targetYear}-${String(targetMonth).padStart(2, "0")}`,
          body: `Scheduled month-end close could not find a numeric monthly_returns entry for ${targetYear}-${String(targetMonth).padStart(2, "0")}. No database writes were made.`
        }).catch(() => {});

        return res.status(422).json({
          success: false,
          error: "MISSING_COMPLETED_MONTH_RETURN",
          targetYear,
          targetMonth
        });
      }

      resolvedGrossReturnPct = Number(retRow.gross_return_pct);
      monthlyAnalysisVerification = {
        checked: false,
        reason: isReturnLocked ? "RETURN_ALREADY_LOCKED" : "ADMIN_MANUAL_OVERRIDE"
      };
    } else {
      // Case 2: Unlocked non-manual row (or missing row) -> verify via Myfxbook Monthly Analysis
      const shouldVerifyMonthlyAnalysis =
        Boolean(deps.fetchMonthlyAnalysisReturn) ||
        Boolean(CONFIG.scrapedotdoToken) ||
        (autoCloseEnabled && finalizationEnabled);

      if (shouldVerifyMonthlyAnalysis) {
        const ma = await monthlyAnalysisFetcher({ year: targetYear, month: targetMonth });
        if (!ma || ma.available !== true || ma.grossReturnPct === null || ma.grossReturnPct === undefined || !Number.isFinite(Number(ma.grossReturnPct))) {
          await alertDispatcher({
            severity: "P0",
            subject: `[4XTRACK] Month-End Close Blocked: Monthly Analysis Unavailable (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
            body: `Myfxbook Monthly Analysis return could not be verified for ${targetYear}-${String(targetMonth).padStart(2, "0")} (${ma?.reason || "UNAVAILABLE"}). Month left pending with zero database writes.`
          }).catch(() => {});

          return res.status(422).json({
            success: false,
            error: "MONTHLY_ANALYSIS_UNAVAILABLE",
            reason: ma?.reason || "UNAVAILABLE",
            targetYear,
            targetMonth
          });
        }

        if (ma.capturedAt && evaluateMonthState(targetYear, targetMonth, ma.capturedAt) !== MonthState.HISTORICAL_SETTLED) {
          await alertDispatcher({
            severity: "P0",
            subject: `[4XTRACK] Month-End Close Blocked: Stale Monthly Analysis (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
            body: `Monthly Analysis capture timestamp (${ma.capturedAt}) precedes period settlement in America/Los_Angeles. Month left pending with zero database writes.`
          }).catch(() => {});

          return res.status(422).json({
            success: false,
            error: "MONTHLY_ANALYSIS_STALE",
            capturedAt: ma.capturedAt,
            targetYear,
            targetMonth
          });
        }

        const sourcePct = Number(ma.grossReturnPct);
        if ((!autoCloseEnabled || !finalizationEnabled) && hasNumericStoredReturn && Math.abs(Number(retRow.gross_return_pct) - sourcePct) > 0.005) {
          await alertDispatcher({
            severity: "P0",
            subject: `[4XTRACK] Month-End Close Blocked: Monthly Return Conflict (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
            body: `Stored monthly_returns (${Number(retRow.gross_return_pct)}%) conflicts with Myfxbook Monthly Analysis (${sourcePct}%). Stored row preserved; no database writes were made.`
          }).catch(() => {});

          return res.status(409).json({
            success: false,
            error: "MONTHLY_RETURN_SOURCE_CONFLICT",
            storedGrossReturnPct: Number(retRow.gross_return_pct),
            monthlyAnalysisGrossReturnPct: sourcePct,
            targetYear,
            targetMonth
          });
        }

        resolvedGrossReturnPct = sourcePct;
        monthlyAnalysisVerification = {
          checked: true,
          source: ma.source || "MYFXBOOK_MONTHLY_ANALYSIS",
          grossReturnPct: sourcePct,
          rawLabel: ma.rawLabel || null,
          capturedAt: ma.capturedAt || null,
          priorStoredGrossReturnPct: hasNumericStoredReturn ? Number(retRow.gross_return_pct) : null
        };
      } else {
        if (!hasNumericStoredReturn) {
          await alertDispatcher({
            severity: "P0",
            subject: `[4XTRACK] Month-End Close Blocked: Missing Return for ${targetYear}-${String(targetMonth).padStart(2, "0")}`,
            body: `Scheduled month-end close could not find a numeric monthly_returns entry for ${targetYear}-${String(targetMonth).padStart(2, "0")}. No database writes were made.`
          }).catch(() => {});

          return res.status(422).json({
            success: false,
            error: "MISSING_COMPLETED_MONTH_RETURN",
            targetYear,
            targetMonth
          });
        }

        resolvedGrossReturnPct = Number(retRow.gross_return_pct);
      }
    }

    // 3. Always run in-memory dry-run validation first to verify zero flags & get authoritative inputHash
    const previewOutcome = await executePeriodFinalizationWorkflow({
      db,
      accountingDataLoader,
      yr: targetYear,
      m: targetMonth,
      fundReturnPct: isReturnLocked ? null : resolvedGrossReturnPct,
      dryRun: true,
      finalizationEnabled: false,
      allowOpenReturn: !isReturnLocked,
      adminId: adminSession?.adminId || "cron_month_end_close",
      asOfDate
    });

    if (previewOutcome.statusCode !== 200) {
      await alertDispatcher({
        severity: "P0",
        subject: `[4XTRACK] Month-End Close Validation Failed (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
        body: `Dry-run validation failed with ${previewOutcome.payload?.error}: ${previewOutcome.payload?.message}`,
        details: previewOutcome.payload
      }).catch(() => {});
      return res.status(previewOutcome.statusCode).json(previewOutcome.payload);
    }

    // If automated finalization is gated OFF, stop cleanly in SHADOW_PREVIEW_ONLY mode
    if (!autoCloseEnabled || !finalizationEnabled) {
      await alertDispatcher({
        severity: "P2",
        subject: `[4XTRACK] Month-End Close Preview Ready (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
        body: `Monthly close preview passed cleanly (0 flags). Automatic close is disabled; review and finalize in Admin -> Accounting Preview.`,
        details: previewOutcome.payload?.manifest
      }).catch(() => {});

      return res.status(200).json({
        success: true,
        mode: "SHADOW_PREVIEW_ONLY",
        targetYear,
        targetMonth,
        monthlyAnalysisVerification,
        resolvedGrossReturnPct,
        ...previewOutcome.payload
      });
    }

    // 4. Freeze verified Myfxbook return (or manual override) if not yet locked
    if (!isReturnLocked) {
      if (!freezeEnabled || (!isManualOverride && !monthlyAnalysisVerification.checked)) {
        await alertDispatcher({
          severity: "P0",
          subject: `[4XTRACK] Month-End Close Blocked: Unfrozen/Unverified Return (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
          body: `Monthly return is unlocked and either return freeze is disabled or source "${retRow?.source || ""}" is not verified against Myfxbook Monthly Analysis.`
        }).catch(() => {});

        return res.status(422).json({
          success: false,
          error: "RETURN_NOT_FROZEN",
          source: retRow?.source || null,
          targetYear,
          targetMonth
        });
      }

      const monthName = new Date(Date.UTC(targetYear, targetMonth - 1, 1)).toLocaleString("en-US", {
        month: "long",
        timeZone: "UTC"
      });
      const verifiedTimestamp = monthlyAnalysisVerification.capturedAt || new Date().toISOString();
      const freezePayload = isManualOverride
        ? {
            gross_return_pct: resolvedGrossReturnPct,
            locked: true,
            source: retRow.source || "Manual",
            last_updated: new Date().toISOString(),
            notes: retRow.notes || "Auto-locked manual admin return by month-end cron"
          }
        : {
            gross_return_pct: resolvedGrossReturnPct,
            locked: true,
            source: "MYFXBOOK_COMPLETED_MONTH",
            last_updated: verifiedTimestamp,
            notes: `Auto-frozen by month-end cron after Monthly Analysis verification (${resolvedGrossReturnPct}%) at ${verifiedTimestamp}`
          };

      if (retRow) {
        const { error: freezeErr } = await db
          .from("monthly_returns")
          .update(freezePayload)
          .eq("year", targetYear)
          .eq("month_number", targetMonth);
        if (freezeErr) throw freezeErr;
      } else {
        const { error: freezeErr } = await db
          .from("monthly_returns")
          .insert({
            year: targetYear,
            month_number: targetMonth,
            month: monthName,
            ...freezePayload
          });
        if (freezeErr) throw freezeErr;
      }
    }

    // 5. Execute live atomic finalization + rollover (reads frozen monthly_returns row so returnStatus is FINAL_RETURN_CAPTURED)
    const inputHash = previewOutcome.payload?.manifest?.inputHash || null;
    const liveOutcome = await executePeriodFinalizationWorkflow({
      db,
      accountingDataLoader,
      yr: targetYear,
      m: targetMonth,
      inputHash,
      dryRun: false,
      finalizationEnabled: true,
      allowOpenReturn: false,
      adminId: adminSession?.adminId || "cron_month_end_close",
      asOfDate
    });

    if (liveOutcome.statusCode !== 200) {
      await alertDispatcher({
        severity: "P0",
        subject: `[CRITICAL 4XTRACK] Month-End Close Execution Failed (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
        body: `Month-end finalization failed with ${liveOutcome.payload?.error}: ${liveOutcome.payload?.message}`,
        details: liveOutcome.payload
      }).catch(() => {});
      return res.status(liveOutcome.statusCode).json(liveOutcome.payload);
    }

    await alertDispatcher({
      severity: "P2",
      subject: `[4XTRACK] Month-End Close Completed (${targetYear}-${String(targetMonth).padStart(2, "0")})`,
      body: liveOutcome.payload?.message || "Completed.",
      details: liveOutcome.payload?.manifest
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      mode: "AUTO_FINALIZED",
      targetYear,
      targetMonth,
      monthlyAnalysisVerification,
      resolvedGrossReturnPct,
      ...liveOutcome.payload
    });
  } catch (err) {
    console.error("[Cron Month-End Close ERROR]:", err);
    await alertDispatcher({
      severity: "P0",
      subject: "[CRITICAL 4XTRACK] Month-End Close Cron Exception",
      body: `Month-end close cron threw an exception: ${err.message}`
    }).catch(() => {});
    return res.status(500).json({ error: "MONTH_END_CLOSE_FAILED", message: err.message });
  }
}
