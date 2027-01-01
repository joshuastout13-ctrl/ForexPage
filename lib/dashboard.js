import { readSheet, num, bool, monthNum, filterInvestors } from "./sheets.js";
import { readSupabaseTable, normalizeRow, isAuthoritativeProductionDbConfigured } from "./supabase.js";
import { CONFIG } from "./config.js";
import { getMyfxbookLive } from "./myfxbook.js";
import { getApplicableCommissionShare, getApplicableCommissionShares } from "./commission-utils.js";
import { parseStoredBeneficiaries } from "./beneficiaries.js";
import {
  calculateBalanceAffectingDeposits,
  calculateTotalExternalCash,
  calculateLifetimePerformance,
  calculateLifetimeSettledWithdrawals,
  calculateCumulativeTimeWeightedReturn
} from "./accounting-engine.js";
import { getFundAccountingDate, evaluateMonthState, getLastCompletedMonth, MonthState } from "./month-state.js";

import Decimal from "decimal.js";
Decimal.set({ precision: 20, rounding: Decimal.ROUND_HALF_UP });

function pctToNum(s) {
  return num(String(s || "").replace(/[%\s]/g, ""), 0);
}

function precise(val) {
  return new Decimal(val || 0).toNumber();
}

function roundMoney(d) {
  return new Decimal(d || 0).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * Single authoritative commission accounting-status resolver shared across
 * breakdown display, capitalization rollover, and API summary booking.
 * Fails closed on open, unfinalized, mixed/unlocked, or unverified superseded states.
 */
export function resolveMonthCommissionDisplayState({
  commissionsEarned = new Decimal(0),
  prematureCommissionsForMonth = new Decimal(0),
  hasSupersededForMonth = false,
  activeCommsCount = 0,
  hasCommDeposit = false,
  returnRow = null,
  historyRow = null,
  isReturnLocked = false,
  isHistoryLocked = true,
  isHistoricalCompleted = false,
  isOpenMonth = false,
  isUnfinalizedCompletedMonth = false,
  isCalendarCompletedUnfinalized = false,
  isManualHistory = false,
  isHistoryUnlockedPlaceholder = false
}) {
  const earnedDec = new Decimal(commissionsEarned || 0);
  const prematureDec = new Decimal(prematureCommissionsForMonth || 0);
  const retLocked = returnRow ? bool(returnRow.locked) : Boolean(isReturnLocked);
  const histLocked = historyRow ? bool(historyRow.locked) : Boolean(isHistoryLocked);

  const isMonthFinalizedLocked = Boolean(
    isHistoricalCompleted &&
    !isUnfinalizedCompletedMonth &&
    !isCalendarCompletedUnfinalized &&
    retLocked &&
    histLocked
  );
  const hasCommissionActivityForMonth = Boolean(
    earnedDec.gt(0) ||
    prematureDec.gt(0) ||
    hasSupersededForMonth ||
    activeCommsCount > 0 ||
    hasCommDeposit
  );
  const isReturnManualOverride = Boolean(
    returnRow && (returnRow.is_override === true || String(returnRow.is_override).trim().toLowerCase() === "true")
  );
  const isMixedOrUnlockedCompletedMonth = Boolean(
    (isHistoricalCompleted || isCalendarCompletedUnfinalized) &&
    !(isManualHistory && !isHistoryUnlockedPlaceholder) &&
    !isReturnManualOverride &&
    historyRow &&
    returnRow &&
    hasCommissionActivityForMonth &&
    ((retLocked && historyRow.locked === false) || (!retLocked && historyRow.locked === true))
  );
  const hasUnfinalizedSuperseded = Boolean(
    hasSupersededForMonth &&
    (!isMonthFinalizedLocked || (activeCommsCount === 0 && !hasCommDeposit))
  );
  const isCommissionPendingClose = Boolean(
    isUnfinalizedCompletedMonth || isCalendarCompletedUnfinalized
  );
  const isMonthCommissionUnavailable = Boolean(
    prematureDec.gt(0) ||
    hasUnfinalizedSuperseded ||
    isCommissionPendingClose ||
    isMixedOrUnlockedCompletedMonth
  );
  const isManualOverrideReadyInOpen = Boolean(
    isOpenMonth && historyRow && isManualHistory && !isHistoryUnlockedPlaceholder
  );
  const isBookable = Boolean(
    (!isOpenMonth || isManualOverrideReadyInOpen) &&
    !isCommissionPendingClose &&
    !isMonthCommissionUnavailable
  );
  const bookedAmountNum = isBookable ? roundMoney(earnedDec).toNumber() : 0;
  const verificationStatus = (isCommissionPendingClose || isMonthCommissionUnavailable)
    ? "UNVERIFIED"
    : "VERIFIED";

  return {
    isBookable,
    isMonthFinalizedLocked,
    hasUnfinalizedSuperseded,
    isMixedOrUnlockedCompletedMonth,
    isMonthCommissionUnavailable,
    displayCommissionsEarned: bookedAmountNum,
    activeCommissionsEarned: bookedAmountNum,
    commissionsEarned: bookedAmountNum,
    verificationStatus,
    statusText: verificationStatus === "UNVERIFIED" ? "Temporarily unavailable while being verified" : null
  };
}

/**
 * Aggregates confirmed deposits and non-cancelled withdrawals for a single investor and calendar year.
 * Extracted so both the primary fund-year loop and multi-year rollover share identical parsing rules.
 */
function aggregateInvestorCashflowsForYear({
  depositsSheet,
  withdrawalsSheet,
  internalId,
  investorIdSet,
  year,
  fallbackYear
}) {
  const depByMonth = {};
  const commDepByMonthRaw = {};
  const defaultYear = fallbackYear ?? year;

  depositsSheet.forEach((r) => {
    const rowInvId = String(r.investor_id ?? r.investorid ?? r.id ?? "").trim().toLowerCase();
    if (rowInvId !== internalId.toLowerCase() && !investorIdSet.has(rowInvId)) return;

    // Exclude VOID, CANCELLED, and REJECTED records (both legacy type='VOID' and new status column)
    const typeStr = String(r.type ?? '').toUpperCase();
    const statusStr = String(r.status ?? '').toUpperCase();
    if (typeStr === 'VOID' || statusStr === 'VOID' || statusStr === 'CANCELLED' || statusStr === 'REJECTED') return;

    const depDateRaw = String(r.effective_accounting_date ?? r.date ?? '').trim();
    const depYearMatch = depDateRaw.match(/^(\d{4})-/);
    const depYear = r.year ? num(r.year) : (depYearMatch ? Number(depYearMatch[1]) : defaultYear);
    if (depYear !== year) return;

    // CRITICAL: HISTORICAL_PROVENANCE deposits do NOT affect the accounting balance.
    // They establish Total Deposits provenance only. The economic effect of this cash
    // is already present in the imported/cutover accounting baseline.
    const treatment = String(r.accounting_treatment || 'NEW_CASH').toUpperCase();
    const isHistoricalProvenance = treatment === 'HISTORICAL_PROVENANCE';

    const depMonthMatch = depDateRaw.match(/^\d{4}-(\d{2})/);
    const m = depMonthMatch ? Number(depMonthMatch[1]) : monthNum(r);
    if (m >= 1 && m <= 12) {
      const amt = num(r.amount ?? r.Amount, 0);
      // Only NEW_CASH deposits feed the monthly balance compounding loop
      if (!isHistoricalProvenance && !r.is_commission && !r.iscommission) {
        depByMonth[m] = (depByMonth[m] || 0) + amt;
      }
      if (r.is_commission || r.iscommission) {
        commDepByMonthRaw[m] = (commDepByMonthRaw[m] || 0) + amt;
      }
    }
  });

  // Adjust depByMonth so only the regular deposit is used for balance calculations.
  const commDepByMonth = commDepByMonthRaw;
  Object.keys(commDepByMonth).forEach(m => {
    depByMonth[m] = (depByMonth[m] || 0) - commDepByMonth[m];
  });

  const wdByMonth = {};
  const pendingWdByMonth = {};
  const drawFulfillmentByMonth = {};
  withdrawalsSheet.forEach((r) => {
    const rowInvId = String(r.investor_id ?? r.investorid ?? r.id ?? "").trim().toLowerCase();
    if (rowInvId !== internalId.toLowerCase() && !investorIdSet.has(rowInvId)) return;

    const wdDateRaw = String(r.effective_accounting_date ?? r.effectiveDate ?? r.request_date ?? '').trim();
    const wdYearMatch = wdDateRaw.match(/^(\d{4})-/);
    const hasExplicitWdYear = (r.effectiveyear !== undefined && r.effectiveyear !== null && r.effectiveyear !== '') ||
      (r.year !== undefined && r.year !== null && r.year !== '');
    const wdYear = hasExplicitWdYear
      ? num(r.effectiveyear ?? r.year)
      : (wdYearMatch ? Number(wdYearMatch[1]) : defaultYear);
    if (wdYear !== year) return;

    const m = monthNum(r);
    const status = String(r.status ?? r.Status ?? "active").toLowerCase();
    const isPending = status === "pending";
    const isCancelled = status === "cancelled" || status === "rejected" || status === "void" || status === "voided";

    if (m >= 1 && m <= 12 && !isCancelled) {
      const amt = num(r.amount ?? r.Amount, 0);
      const isDrawLinked = Boolean(
        r.is_draw === true || String(r.is_draw).toLowerCase() === 'true' ||
        r.draw_fulfillment === true || String(r.draw_fulfillment).toLowerCase() === 'true' ||
        (r.purpose && String(r.purpose).trim().toLowerCase() === 'monthly_draw') ||
        (r.type && String(r.type).trim().toLowerCase() === 'monthly_draw') ||
        (r.source_event_type && String(r.source_event_type).trim().toUpperCase() === 'CONTRACTUAL_MONTHLY_DRAW') ||
        r.linked_draw_id || r.draw_fulfillment_id
      );
      if (isPending) {
        pendingWdByMonth[m] = (pendingWdByMonth[m] || 0) + amt;
      } else {
        wdByMonth[m] = (wdByMonth[m] || 0) + amt;
        if (isDrawLinked) {
          drawFulfillmentByMonth[m] = (drawFulfillmentByMonth[m] || 0) + amt;
        }
      }
    }
  });

  return { depByMonth, commDepByMonth, wdByMonth, pendingWdByMonth, drawFulfillmentByMonth };
}

/**
 * Builds the full dashboard payload for a given investor ID.
 * 
 * @param {string} investorId - Target investor ID or username.
 * @param {Object} [preloadedData=null] - Optional preloaded data bundle.
 * @param {Object} [options={}] - Options object.
 * @param {boolean} [options.mustBeAuthoritative=false] - When true, strictly requires authoritative production Supabase connection and aborts on non-authoritative fallback.
 */

export async function buildInvestorDashboard(investorId, preloadedData = null, options = {}) {
  const { mustBeAuthoritative = false } = options || {};
  const requestedYearOpt = (
    options?.year !== undefined &&
    options?.year !== null &&
    String(options.year).trim() !== "" &&
    Number.isInteger(Number(options.year)) &&
    Number(options.year) >= 2020 &&
    Number(options.year) <= 2100
  )
    ? Number(options.year)
    : null;
  const id = String(investorId ?? "").trim();
  if (!id) throw Object.assign(new Error("Missing investor ID"), { status: 400 });

  const useSupabase = process.env.DATA_SOURCE === "supabase";
  const isAuthoritative = isAuthoritativeProductionDbConfigured();

  if (mustBeAuthoritative && (!useSupabase || !isAuthoritative)) {
    throw new Error("AUTHORITATIVE_PRODUCTION_DB_UNAVAILABLE: Financial preflight or calculation requires authoritative production database (julhldzkiqdeuuoqmvlo), but it is not configured or connected.");
  }

  let rawInvestors, accounts, returnsSheet, depositsSheet, withdrawalsSheet, live;
  let historyTable = [];
  let commissionEarningsTable = [];
  let commissionSharesTable = [];
  let commissionRulesTable = [];
  let cutoverTable = [];

  if (preloadedData) {
    ({ rawInvestors, accounts, returnsSheet, depositsSheet, withdrawalsSheet, historyTable, commissionEarningsTable, commissionSharesTable, commissionRulesTable, live } = preloadedData);
    cutoverTable = preloadedData.cutovers ?? preloadedData.cutoverAdjustments ?? [];
    if (useSupabase) {
      if (rawInvestors) rawInvestors = rawInvestors.map(normalizeRow);
      if (accounts) accounts = accounts.map(normalizeRow);
      if (returnsSheet) returnsSheet = returnsSheet.map(normalizeRow);
      if (depositsSheet) depositsSheet = depositsSheet.map(normalizeRow);
      if (withdrawalsSheet) withdrawalsSheet = withdrawalsSheet.map(normalizeRow);
      if (historyTable) historyTable = historyTable.map(normalizeRow);
      if (commissionEarningsTable) commissionEarningsTable = commissionEarningsTable.map(normalizeRow);
      if (commissionSharesTable) commissionSharesTable = commissionSharesTable.map(normalizeRow);
      if (commissionRulesTable) commissionRulesTable = commissionRulesTable.map(normalizeRow);
      if (cutoverTable) cutoverTable = cutoverTable.map(normalizeRow);
    }
  } else if (useSupabase) {
    console.log(`[Dashboard] Loading data from Supabase for investor ${id}`);
    
    // 1. Fetch core/small tables first
    const [invs, accs, rets, commS, commR, liveData, cuts] = await Promise.all([
      readSupabaseTable("investors"),
      readSupabaseTable("investor_accounts"),
      readSupabaseTable("monthly_returns"),
      readSupabaseTable("commission_shares"),
      readSupabaseTable("commission_rules"),
      getMyfxbookLive({ skipScraper: true }),
      readSupabaseTable("account_cutover_adjustments")
    ]);

    rawInvestors = invs;
    const investors = filterInvestors(rawInvestors);
    const targetId = id.toLowerCase();
    const investor = investors.find((r) => {
      const rowUser = String(r.portal_username ?? r.portalusername ?? r.username ?? "").trim().toLowerCase();
      const rowId = String(r.investorsinvestorid ?? r.investorid ?? r.id ?? "").trim().toLowerCase();
      return rowUser === targetId || rowId === targetId;
    });

    if (!investor) throw Object.assign(new Error(`Investor not found: "${id}"`), { status: 404 });

    const internalId = String(investor.investorsinvestorid ?? investor.investorid ?? investor.id ?? investor.portalusername ?? "").trim();

    const investorIdSet = new Set([
      internalId, investor.id, investor.portalusername, investor.portal_username, investor.username,
      investor.email, investor.portal_email, investor.investorsinvestorid, investor.investorid
    ].filter(Boolean).map(s => String(s).trim().toLowerCase()));

    // Resolve source investor IDs needed for commission calculations
    const requiredInvestorIds = new Set(investorIdSet);
    [...commS, ...commR].forEach(r => {
      const recId = String(r.recipient_investor_id || r.recipient_id || r.recipientid || '').trim().toLowerCase();
      if (investorIdSet.has(recId)) {
        const srcId = String(r.source_investor_id || r.investor_id || r.investorid || '').trim().toLowerCase();
        if (srcId) requiredInvestorIds.add(srcId);
      }
    });

    const expandedRequiredIds = new Set(requiredInvestorIds);
    rawInvestors.forEach(inv => {
       const mappedIds = [inv.id, inv.portal_username, inv.investorsinvestorid, inv.investorid].filter(Boolean).map(s => String(s).trim().toLowerCase());
       if (mappedIds.some(m => requiredInvestorIds.has(m))) {
           mappedIds.forEach(m => expandedRequiredIds.add(m));
       }
    });
    const idArray = Array.from(expandedRequiredIds);

    // 2. Fetch large transaction tables filtered specifically for required investors
    const byInvestorId = q => q.in("investor_id", idArray);
    const minCommFetchYear = Math.min(CONFIG.defaultFundYear, requestedYearOpt || CONFIG.defaultFundYear) - 1;
    const byTargetYearAndAfter = q => q.gte("year", minCommFetchYear);

    const [deps, wds, hist, commE] = await Promise.all([
      readSupabaseTable("deposits", { queryModifier: byInvestorId }),
      readSupabaseTable("withdrawals", { queryModifier: byInvestorId }),
      readSupabaseTable("investor_monthly_history", { queryModifier: byInvestorId }),
      readSupabaseTable("commission_earnings", { queryModifier: byTargetYearAndAfter })
    ]);

    accounts = accs;
    returnsSheet = rets;
    depositsSheet = deps;
    withdrawalsSheet = wds;
    historyTable = hist;
    commissionEarningsTable = commE;
    commissionSharesTable = commS;
    commissionRulesTable = commR;
    live = liveData;
    cutoverTable = cuts || [];
  } else {
    console.log(`[Dashboard] Loading data from Google Sheets for investor ${id}`);
    [rawInvestors, accounts, returnsSheet, depositsSheet, withdrawalsSheet, live] = await Promise.all([
      readSheet(CONFIG.tabs.investors),
      readSheet(CONFIG.tabs.investorAccounts),
      readSheet(CONFIG.tabs.monthlyReturns),
      readSheet(CONFIG.tabs.deposits),
      readSheet(CONFIG.tabs.withdrawals),
      getMyfxbookLive({ skipScraper: true })
    ]);
    historyTable = [];
    commissionEarningsTable = [];
    commissionSharesTable = [];
    commissionRulesTable = [];
    cutoverTable = [];
  }

  const investors = filterInvestors(rawInvestors);


  // 1. Find the investor (case-insensitive, matching by username or internal ID)
  const targetId = id.toLowerCase();
  const investor = investors.find((r) => {
    const rowUser = String(r.portal_username ?? r.portalusername ?? r.username ?? "").trim().toLowerCase();
    const rowId = String(r.investorsinvestorid ?? r.investorid ?? r.id ?? "").trim().toLowerCase();
    return rowUser === targetId || rowId === targetId;
  });
  
  if (!investor) {
    throw Object.assign(new Error(`Investor not found: "${id}"`), { status: 404 });
  }

  // 2. Resolve Internal ID (Used for filtering other tabs)
  // Mapping based on "Investors Investor ID" or "Investor ID"
  const internalId = String(
    investor.investorsinvestorid ?? investor.investorid ?? investor.id ?? investor.portalusername ?? ""
  ).trim();

  const investorIdSet = new Set([
    internalId,
    investor.id,
    investor.portalusername,
    investor.portal_username,
    investor.username,
    investor.email,
    investor.portal_email,
    investor.investorsinvestorid,
    investor.investorid
  ].filter(Boolean).map(s => String(s).trim().toLowerCase()));

  // 3. Aggregate Starting Capital from Investor_Accounts
  const investorAccounts = accounts.filter((r) => {
    const rowInvId = String(r.investor_id ?? r.investorid ?? r.id ?? "").trim().toLowerCase();
    return rowInvId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(rowInvId));
  });
  let startCapital = 0;
  const activeAccounts = investorAccounts.filter((r) => bool(r.status ?? r.Status));
  
  if (activeAccounts.length > 0) {
    startCapital = activeAccounts.reduce((sum, r) => sum + num(r.startingcapital ?? r.capital ?? r.Amount), 0);
  } else if (investorAccounts.length > 0) {
    // Fallback to first matching account if none are explicitly "Active"
    startCapital = num(investorAccounts[0].startingcapital ?? investorAccounts[0].capital ?? investorAccounts[0].Amount);
  }

  // 4. Setup Investor metadata
  const splitPct = num(investor.split_pct ?? investor.investorsplit ?? investor.investorsplitpct ?? investor.split, 100);
  const recurringDraw = num(investor.recurringmonthlydraw ?? investor.monthlydraw, 0);
  const startDateStr = String(investor.start_date ?? investor.opendate ?? investor.startdate ?? investor.date ?? "");
  // Force parsing as UTC mid-day to avoid timezone drift (e.g. March 1st becoming Feb 28th)
  let startDate = null;
  if (startDateStr) {
    const d = new Date(startDateStr);
    if (!isNaN(d.getTime())) {
      startDate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0));
    }
  }

  const firstName = String(investor.firstname ?? "").trim();
  const lastName = String(investor.lastname ?? "").trim();
  const displayName = [firstName, lastName].filter(Boolean).join(" ") || String(investor.name ?? id).trim();

  // 5. Determine authoritative as-of period BEFORE resolving targetYear
  let effectiveAsOfDate = options?.asOfDate || preloadedData?.asOfDate || null;
  if (!effectiveAsOfDate && preloadedData && Array.isArray(preloadedData.returnsSheet) && preloadedData.returnsSheet.length > 0 && preloadedData.returnsSheet.length < 11) {
    const maxReturnMonth = Math.max(...preloadedData.returnsSheet.map(r => monthNum(r)).filter(m => m >= 1 && m <= 12));
    if (maxReturnMonth >= 1 && maxReturnMonth <= 12) {
      effectiveAsOfDate = `${CONFIG.defaultFundYear}-${String(maxReturnMonth).padStart(2, "0")}-15T12:00:00Z`;
    }
  }
  const fundDate = getFundAccountingDate(effectiveAsOfDate);
  const currentMonthIdx = fundDate.monthNumber; // 1-12
  const currentYearIdx = fundDate.year;

  // Map returns, deposits, and withdrawals for selected year (defaults to current fund year, >= defaultFundYear)
  const targetYear = requestedYearOpt !== null ? requestedYearOpt : Math.max(CONFIG.defaultFundYear, currentYearIdx);
  const CALENDAR_MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const monthlyReturns = (returnsSheet || []).filter((r) => num(r.Year ?? r.year) === targetYear);
  let monthlyHistory = monthlyReturns
    .map((r) => ({
      month: String(r.Month ?? r.month ?? "").trim(),
      monthNumber: monthNum(r),
      grossReturnPct: num(r.gross_return_pct ?? r.grossreturn ?? r.grossreturnpct ?? r.return, 0)
    }))
    .filter((r) => r.monthNumber >= 1 && r.monthNumber <= 12)
    .sort((a, b) => a.monthNumber - b.monthNumber);
  if (monthlyHistory.length === 0) {
    monthlyHistory = CALENDAR_MONTH_NAMES.map((month, idx) => ({
      month,
      monthNumber: idx + 1,
      grossReturnPct: 0
    }));
  }

  const {
    depByMonth,
    commDepByMonth,
    wdByMonth,
    pendingWdByMonth,
    drawFulfillmentByMonth
  } = aggregateInvestorCashflowsForYear({
    depositsSheet,
    withdrawalsSheet,
    internalId,
    investorIdSet,
    year: targetYear,
    fallbackYear: targetYear
  });

  const historyRecords = (historyTable || []).filter(r => {
    const rId = String(r.investor_id || r.investorid || "").trim().toLowerCase();
    return (rId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(rId))) && num(r.year) === targetYear;
  });

  // 5. Compounding Logic with High-Precision Decimal math
  let balance = new Decimal(startCapital);
  let totalGain = new Decimal(0);
  let totalWithdrawals = new Decimal(0);
  let summaryBalance = new Decimal(startCapital); // The "Current" balance for summary card
  const decSplitPct = new Decimal(splitPct);
  const decRecurringDraw = new Decimal(recurringDraw);

  if (targetYear > 2026) {
    const priorYear = targetYear - 1;
    const startedBeforeTargetYear = !startDate || startDate.getUTCFullYear() < targetYear;
    if (startedBeforeTargetYear) {
      const priorDecHist = (historyTable || []).find(r => {
        const rId = String(r.investor_id || r.investorid || "").trim().toLowerCase();
        return (rId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(rId))) &&
          num(r.year) === priorYear &&
          num(r.month_number) === 12;
      });
      const {
        depByMonth: priorDecDepByMonth,
        wdByMonth: priorDecWdByMonth
      } = aggregateInvestorCashflowsForYear({
        depositsSheet,
        withdrawalsSheet,
        internalId,
        investorIdSet,
        year: priorYear,
        fallbackYear: priorYear
      });
      const priorDecDeps = new Decimal(priorDecDepByMonth[12] || 0);
      const priorDecWds = new Decimal(priorDecWdByMonth[12] || 0);

      if (priorDecHist) {
        const priorDecLocked = priorDecHist.locked !== false;
        let priorDecComm = new Decimal(0);
        if (priorDecLocked && commissionEarningsTable && commissionEarningsTable.length > 0) {
          commissionEarningsTable.forEach(r => {
            const recId = String(r.recipient_id || r.recipientid || r.recipient_investor_id || "").trim().toLowerCase();
            const st = String(r.status || "").trim().toUpperCase();
            if ((recId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(recId))) &&
              num(r.year) === priorYear &&
              num(r.month_number) === 12 &&
              st !== "SUPERSEDED" && st !== "VOID") {
              priorDecComm = priorDecComm.add(roundMoney(r.amount));
            }
          });
        }
        let priorDecEnd = new Decimal(priorDecHist.ending_balance || 0);
        if (!priorDecLocked && Number(priorDecHist.deposits || 0) === 0 && Number(priorDecHist.withdrawals || 0) === 0 && (priorDecDeps.gt(0) || priorDecWds.gt(0))) {
          priorDecEnd = Decimal.max(0, new Decimal(priorDecHist.opening_balance || 0).add(priorDecDeps).sub(priorDecWds));
        }
        balance = Decimal.max(0, priorDecEnd.add(roundMoney(priorDecComm)));
        summaryBalance = balance;
      } else {
        balance = Decimal.max(0, new Decimal(startCapital).add(priorDecDeps).sub(priorDecWds));
        summaryBalance = balance;
      }
    }
  }

  const returnRowByMonth = new Map();
  (returnsSheet || []).forEach(r => {
    if (num(r.year ?? r.Year, targetYear) === targetYear) {
      const m = monthNum(r);
      if (m >= 1 && m <= 12) returnRowByMonth.set(m, r);
    }
  });

  // Fail-closed detector for premature intramonth commission records in unlocked months
  // (e.g. rows created on Day 1 of a month before month-end close while monthly_returns is unlocked).
  const isPrematureCommissionRecord = (commRow, year, m, retMap = returnRowByMonth) => {
    if (!commRow || !commRow.created_at) return false;
    const retRow = retMap.get(m);
    const isReturnLocked = retRow ? bool(retRow.locked) : false;
    if (isReturnLocked) return false;
    const createdDate = new Date(commRow.created_at);
    if (isNaN(createdDate.getTime())) return false;
    const lastDayOfMonthUtc = new Date(Date.UTC(year, m, 0, 0, 0, 0));
    return createdDate.getTime() < lastDayOfMonthUtc.getTime();
  };

  // Shared helper so primary targetYear loop and multi-year rollover aggregate month commissions identically.
  const computeMonthCommissions = (year, m, commDepAmount, retMap = returnRowByMonth) => {
    let earned = new Decimal(0);
    let premature = new Decimal(0);
    let hasSuperseded = false;
    let activeCount = 0;
    if (commissionEarningsTable && commissionEarningsTable.length > 0) {
      const allMonthComms = commissionEarningsTable.filter(r => {
        const recId = String(r.recipient_id || r.recipientid || r.recipient_investor_id || "").trim().toLowerCase();
        return (recId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(recId))) &&
          num(r.year) === year &&
          num(r.month_number) === m;
      });
      hasSuperseded = allMonthComms.some(r => String(r.status || "").trim().toUpperCase() === "SUPERSEDED");
      const activeComms = allMonthComms.filter(r => {
        const st = String(r.status || "").trim().toUpperCase();
        return st !== "SUPERSEDED" && st !== "VOID";
      });
      activeCount = activeComms.length;
      activeComms.forEach(r => {
        const amt = roundMoney(r.amount);
        if (isPrematureCommissionRecord(r, year, m, retMap)) {
          premature = premature.add(amt);
        } else {
          earned = earned.add(amt);
        }
      });
    }
    if (commDepAmount) {
      earned = earned.add(roundMoney(commDepAmount));
    }
    return {
      commissionsEarned: roundMoney(earned),
      prematureCommissionsForMonth: roundMoney(premature),
      hasSupersededForMonth: hasSuperseded,
      activeCommsCount: activeCount
    };
  };

  const breakdown = [];
  const cumulativeTwrPeriods = [];
  let investorCompoundedYtd = new Decimal(1);
  let cumulativeUnverifiedComm = new Decimal(0);
  let hasUnfinalizedCompletedMonth = false;
  const unfinalizedCompletedMonths = [];
  const monthCommissionStateByMonth = new Map();
  const settledPerformanceMonths = [];
  const unlockedReturnPerfMonths = [];
  const unlockedHistoryPerfMonths = [];
  const unverifiedCommissionMonths = new Set();

  // Include settled funded trading months from prior years (when viewing a later year tab like 2027)
  if (targetYear > CONFIG.defaultFundYear) {
    for (let priorY = CONFIG.defaultFundYear; priorY < targetYear; priorY++) {
      const priorRetByMonth = new Map();
      (returnsSheet || []).forEach(r => {
        if (num(r.year ?? r.Year, -1) === priorY) {
          const pm = monthNum(r);
          if (pm >= 1 && pm <= 12) priorRetByMonth.set(pm, r);
        }
      });
      const priorHistRows = (historyTable || []).filter(r => {
        const rId = String(r.investor_id || r.investorid || "").trim().toLowerCase();
        return (rId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(rId))) && num(r.year) === priorY;
      });
      for (let pm = 1; pm <= 12; pm++) {
        const priorStarted = !startDate ||
          (priorY > startDate.getUTCFullYear()) ||
          (priorY === startDate.getUTCFullYear() && pm >= (startDate.getUTCMonth() + 1));
        if (!priorStarted) continue;
        const pCalState = evaluateMonthState(priorY, pm, effectiveAsOfDate);
        if (pCalState !== MonthState.HISTORICAL_SETTLED) continue;
        const pRetRow = priorRetByMonth.get(pm) || null;
        const pHistRow = priorHistRows.find(hr => num(hr.month_number) === pm) || null;
        const pRetLocked = pRetRow ? bool(pRetRow.locked) : false;
        const pHistLocked = pHistRow ? bool(pHistRow.locked) : false;
        const pIsManual = pHistRow ? bool(pHistRow.is_manual) : false;
        const pSettled = Boolean((pHistRow && (pHistLocked || pRetLocked || pIsManual)) || (pRetRow && pRetLocked));
        if (!pSettled) continue;

        const pOpen = new Decimal(pHistRow ? (pHistRow.opening_balance || 0) : 0);
        const pDeps = new Decimal(pHistRow ? (pHistRow.deposits || 0) : 0);
        const pWds = new Decimal(pHistRow ? (pHistRow.withdrawals || 0) : 0);
        const pDraw = new Decimal(pHistRow ? (pHistRow.recurring_draw || 0) : 0);
        const pEnd = new Decimal(pHistRow ? (pHistRow.ending_balance || 0) : 0);
        const pAdjStart = pOpen.add(pDeps).sub(pWds);
        const pGrossPct = pRetRow
          ? new Decimal(pRetRow.gross_return_pct ?? pRetRow.grossreturn ?? pRetRow.grossreturnpct ?? pRetRow.return ?? 0)
          : new Decimal(pHistRow ? (pHistRow.gross_return_pct || 0) : 0);
        const pEffPct = (pIsManual && pHistRow && pHistRow.manual_return_pct !== null && pHistRow.manual_return_pct !== undefined)
          ? new Decimal(pHistRow.manual_return_pct)
          : pGrossPct.mul(decSplitPct).div(100);
        const pGain = (pHistRow && pHistRow.manual_gain_amount !== null && pHistRow.manual_gain_amount !== undefined)
          ? new Decimal(pHistRow.manual_gain_amount)
          : (pHistRow ? pEnd.sub(pAdjStart).add(pDraw) : new Decimal(0));

        cumulativeTwrPeriods.push({
          year: priorY,
          monthNumber: pm,
          openingBalance: pOpen.toNumber(),
          adjustedStartingBalance: pAdjStart.toNumber(),
          effectiveReturnPct: pEffPct.toNumber(),
          tradingGain: pGain.toNumber(),
          isSettled: true,
          isOpenMonth: false,
          isUnfinalizedCompletedMonth: false
        });
      }
    }
  }

  for (const row of monthlyHistory) {
    const m = row.monthNumber;
    
    // Start date check (Zero rows before investor starts)
    const isStarted = !startDate || (targetYear > startDate.getUTCFullYear()) || 
                      (targetYear === startDate.getUTCFullYear() && m >= (startDate.getUTCMonth() + 1));

    if (!isStarted) {
      breakdown.push({
        month: row.month, monthNumber: m, grossReturnPct: 0, effectiveReturnPct: 0,
        startingBalance: 0, gain: 0, recurringDraw: 0, oneTimeWithdrawal: 0, deposits: 0, endingBalance: 0
      });
      continue;
    }

    const deps = new Decimal(depByMonth[m] || 0);
    const wds = new Decimal(wdByMonth[m] || 0);
    const pendingWds = new Decimal(pendingWdByMonth[m] || 0);
    const grossPct = new Decimal(row.grossReturnPct || 0);

    let effPct = grossPct.mul(decSplitPct).div(100);

    // Check for manual history override
    const historyRow = historyRecords.find(hr => hr.month_number === m);
    const isHistoryUnlockedPlaceholder = Boolean(historyRow && historyRow.locked === false);
    const isManual = historyRow ? bool(historyRow.is_manual ?? historyRow.ismanual) : false;

    // Authoritative Month State (America/Los_Angeles)
    // Calendar-prior months stay settled when supported by return lock, manual override, or settled history ledger,
    // while calendar rollover alone does not settle unfinalized placeholders (e.g. unlocked Oct with $0 settled gain).
    const calendarMonthState = evaluateMonthState(targetYear, m, effectiveAsOfDate);
    const monthState = evaluateMonthState(targetYear, m, effectiveAsOfDate, { returnsList: returnsSheet, historyList: historyTable });
    const isPastOrCurrent = (monthState !== MonthState.FUTURE);
    const isHistoricalCompleted = (monthState === MonthState.HISTORICAL_SETTLED);
    const isOpenMonth = (monthState === MonthState.CURRENT_OPEN);
    const isHistoricalOrCurrent = isPastOrCurrent || (historyRow && isManual);

    // Check for authorized cutover adjustment for this investor and period
    const cutoverRow = (cutoverTable || []).find(c => {
      const cInvId = String(c.investor_id || c.investorid || '').trim().toLowerCase();
      return (cInvId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(cInvId))) &&
        num(c.year) === targetYear &&
        num(c.month_number || c.month) === m;
    });
    
    // Calculation order per Josh Confirmed General Accounting Rule:
    // 1. prior ending balance + prior capitalized commissions (or authorized cutover baseline)
    // 2. + new deposits
    // 3. - approved/completed withdrawals
    // 4. apply gross return x split % on return-eligible capital base
    // 5. - recurring draw
    // If an unlocked placeholder history row had premature unverified commissions baked into its opening_balance,
    // or is an open-month placeholder whose prior unclosed balance updated, roll cleanly from settled/prior balance.
    const isProjectionVoidedPlaceholder = Boolean(
      isHistoryUnlockedPlaceholder &&
      String(historyRow.notes || "").trim().toUpperCase().startsWith("PROJECTION_VOIDED")
    );
    const isUnclosedOpenPlaceholder = Boolean(
      isOpenMonth &&
      isHistoryUnlockedPlaceholder &&
      !isManual &&
      unfinalizedCompletedMonths.includes(m - 1)
    );
    const prevMonthY = m === 1 ? targetYear - 1 : targetYear;
    const prevMonthNum = m === 1 ? 12 : m - 1;
    const wasPrevMonthPreStart = Boolean(
      startDate &&
      (prevMonthY < startDate.getUTCFullYear() ||
        (prevMonthY === startDate.getUTCFullYear() && prevMonthNum < (startDate.getUTCMonth() + 1)))
    );
    const isPreStartZeroOpeningPlaceholder = Boolean(
      isHistoryUnlockedPlaceholder &&
      !isManual &&
      wasPrevMonthPreStart &&
      new Decimal(historyRow?.opening_balance || 0).eq(0) &&
      startCapital > 0
    );
    const isFutureZeroProjectionAfterActive = Boolean(
      !isPastOrCurrent &&
      isHistoryUnlockedPlaceholder &&
      !isManual &&
      new Decimal(historyRow?.opening_balance || 0).eq(0) &&
      balance.gt(0)
    );
    const rawHistoryOpening = historyRow ? new Decimal(historyRow.opening_balance || 0) : new Decimal(0);
    const sanitizedHistoryOpening = (
      isProjectionVoidedPlaceholder ||
      isUnclosedOpenPlaceholder ||
      isPreStartZeroOpeningPlaceholder ||
      isFutureZeroProjectionAfterActive
    )
      ? balance
      : ((isHistoryUnlockedPlaceholder && cumulativeUnverifiedComm.gt(0))
          ? Decimal.max(0, rawHistoryOpening.sub(cumulativeUnverifiedComm))
          : rawHistoryOpening);

    const cutoverOpening = cutoverRow?.authorized_opening_balance ?? cutoverRow?.cutover_opening_balance;
    const startingBal = (cutoverRow && cutoverOpening !== null && cutoverOpening !== undefined)
      ? new Decimal(cutoverOpening)
      : (historyRow ? sanitizedHistoryOpening : balance);

    // Settled historical/locked-manual months trust the history snapshot cashflow;
    // open/unfinalized placeholder months must reflect live deposits/withdrawals tables
    // so post-placeholder cashflow edits (e.g., Oct backdated confirmed deposits) are never dropped.
    const useSettledHistoryCashflows = Boolean(
      historyRow && (isHistoricalCompleted || (isManual && !isHistoryUnlockedPlaceholder))
    );
    const effectiveDeps = useSettledHistoryCashflows && historyRow.deposits !== null && historyRow.deposits !== undefined
      ? new Decimal(historyRow.deposits)
      : deps;
    const effectiveWds = useSettledHistoryCashflows && historyRow.withdrawals !== null && historyRow.withdrawals !== undefined
      ? new Decimal(historyRow.withdrawals)
      : wds;

    const adjustedStart = startingBal.add(effectiveDeps).sub(effectiveWds);
    // Single-Counting Invariant: Do not double-deduct recurring draw if withdrawal already recorded
    const fulfilledDraw = new Decimal(drawFulfillmentByMonth[m] || 0);
    const effectiveDrawToDeduct = Decimal.max(0, decRecurringDraw.sub(fulfilledDraw));

    let gain = new Decimal(0);
    let ending = new Decimal(0);

    if (historyRow) {
      // If we have a historical record, it takes priority
      const manualGainBasis = adjustedStart;
      if (historyRow.manual_gain_amount !== null && historyRow.manual_gain_amount !== undefined) {
        gain = new Decimal(historyRow.manual_gain_amount || 0);
      } else {
        const returnPct = (historyRow.manual_return_pct !== null && historyRow.manual_return_pct !== undefined)
          ? new Decimal(historyRow.manual_return_pct)
          : effPct;
        gain = manualGainBasis.mul(returnPct).div(100);
      }
      const rawHistoryEnding = new Decimal(historyRow.ending_balance || 0);
      ending = (isProjectionVoidedPlaceholder || isPreStartZeroOpeningPlaceholder || isFutureZeroProjectionAfterActive)
        ? Decimal.max(0, adjustedStart.sub(effectiveDrawToDeduct))
        : ((isHistoryUnlockedPlaceholder && cumulativeUnverifiedComm.gt(0))
            ? Decimal.max(0, rawHistoryEnding.sub(cumulativeUnverifiedComm))
            : rawHistoryEnding);
    } else {
      // Standard high-precision calculation
      gain = adjustedStart.mul(effPct).div(100);
      ending = Decimal.max(0, adjustedStart.add(gain).sub(effectiveDrawToDeduct));
    }

    // Detect if a calendar-completed month is still an unfinalized open-month placeholder
    // (either demoted to CURRENT_OPEN due to missing lock/override/settled history, or individual unlocked zero-gain row).
    const expectedZeroGainEnding = Decimal.max(0, adjustedStart.sub(effectiveDrawToDeduct));
    const isCalendarCompletedUnfinalized = Boolean(
      calendarMonthState === MonthState.HISTORICAL_SETTLED &&
      !isHistoricalCompleted &&
      !(historyRow && isManual && !isHistoryUnlockedPlaceholder)
    );
    const isUnfinalizedCompletedMonth = Boolean(
      (isCalendarCompletedUnfinalized && isHistoryUnlockedPlaceholder) ||
      (isHistoricalCompleted &&
        isHistoryUnlockedPlaceholder &&
        (historyRow.manual_gain_amount === null || historyRow.manual_gain_amount === undefined) &&
        (historyRow.manual_return_pct === null || historyRow.manual_return_pct === undefined) &&
        ending.sub(expectedZeroGainEnding).abs().lt(0.05) &&
        gain.abs().gt(0.05))
    );

    if (isUnfinalizedCompletedMonth || isCalendarCompletedUnfinalized) {
      hasUnfinalizedCompletedMonth = true;
      unfinalizedCompletedMonths.push(m);
    }

    // Authoritative Open-Month & Unfinalized-Rollover Rule:
    // In an open month (or an unfinalized completed month whose gain has not been settled into ending_balance),
    // unclosed trading gains must NOT be booked into settled accounting.
    const rawEffPct = (isManual && historyRow && historyRow.manual_return_pct !== null && historyRow.manual_return_pct !== undefined ? new Decimal(historyRow.manual_return_pct) : effPct).toNumber();
    const rawGrossPct = grossPct.toNumber();
    let settledGain = gain;
    let settledEffPct = rawEffPct;
    let settledGrossPct = rawGrossPct;

    if ((isOpenMonth && !(historyRow && isManual && !isHistoryUnlockedPlaceholder)) || isUnfinalizedCompletedMonth) {
      settledGain = new Decimal(0);
      settledEffPct = 0;
      settledGrossPct = 0;
      ending = expectedZeroGainEnding;
    }
    
    if (isHistoricalOrCurrent) {
      // Only finalized completed historical months add to settled Total Gain YTD and compound into investor YTD
      if ((isHistoricalCompleted || (historyRow && isManual && !isOpenMonth)) && !isUnfinalizedCompletedMonth) {
        totalGain = totalGain.add(gain);
        const currentEffPct = isManual && historyRow.manual_return_pct !== null && historyRow.manual_return_pct !== undefined ? new Decimal(historyRow.manual_return_pct) : effPct;
        if (isStarted) {
          investorCompoundedYtd = investorCompoundedYtd.mul(new Decimal(1).add(currentEffPct.div(100)));
          const hasSettledMonthEvidence = Boolean(
            (historyRow && !isProjectionVoidedPlaceholder) ||
            Math.abs(row.grossReturnPct || 0) > 0 ||
            gain.abs().gt(0)
          );
          if (hasSettledMonthEvidence) {
            settledPerformanceMonths.push(m);
            const retRowForMonth = returnRowByMonth.get(m);
            const isReturnLockedForMonth = retRowForMonth ? bool(retRowForMonth.locked) : false;
            const isHistoryLockedForMonth = historyRow ? bool(historyRow.locked) : false;
            if (!isReturnLockedForMonth) {
              unlockedReturnPerfMonths.push(m);
            }
            if (historyRow && !isHistoryLockedForMonth) {
              unlockedHistoryPerfMonths.push(m);
            }
          }
        }
      }
      
      // Prioritize settled manual/historical values for the summary card if they exist
      const effectiveWd = useSettledHistoryCashflows ? new Decimal(historyRow.withdrawals || 0) : wds;
      const effectiveDraw = historyRow ? new Decimal(historyRow.recurring_draw || 0) : (ending.gt(0) || decRecurringDraw.gt(0) ? decRecurringDraw : new Decimal(0));
      
      totalWithdrawals = totalWithdrawals.add(effectiveWd).add(effectiveDraw);
      summaryBalance = ending;
    }
    
    // Calculate commissions earned in THIS month using canonical Decimal cent arithmetic
    const {
      commissionsEarned,
      prematureCommissionsForMonth,
      hasSupersededForMonth,
      activeCommsCount
    } = computeMonthCommissions(targetYear, m, commDepByMonth[m], returnRowByMonth);
    if (prematureCommissionsForMonth.gt(0)) {
      unverifiedCommissionMonths.add(m);
    }

    // Unified authoritative month commission status (used consistently by breakdown, rollover, and API summary).
    const retRowForMonthComm = returnRowByMonth.get(m) || null;
    const isReturnLockedForComm = retRowForMonthComm ? bool(retRowForMonthComm.locked) : false;
    const isHistoryLockedForComm = historyRow ? bool(historyRow.locked) : true;
    const monthCommState = resolveMonthCommissionDisplayState({
      commissionsEarned,
      prematureCommissionsForMonth,
      hasSupersededForMonth,
      activeCommsCount,
      hasCommDeposit: Boolean(commDepByMonth[m]),
      returnRow: retRowForMonthComm,
      historyRow,
      isReturnLocked: isReturnLockedForComm,
      isHistoryLocked: isHistoryLockedForComm,
      isHistoricalCompleted,
      isOpenMonth,
      isUnfinalizedCompletedMonth,
      isCalendarCompletedUnfinalized,
      isManualHistory: isManual,
      isHistoryUnlockedPlaceholder
    });
    monthCommissionStateByMonth.set(m, monthCommState);

    const displayCommissionsEarned = monthCommState.displayCommissionsEarned;
    const isMonthCommissionUnavailable = monthCommState.isMonthCommissionUnavailable;
    if (prematureCommissionsForMonth.gt(0)) {
      cumulativeUnverifiedComm = cumulativeUnverifiedComm.add(prematureCommissionsForMonth);
    }
    if (isMonthCommissionUnavailable || monthCommState.hasUnfinalizedSuperseded) {
      unverifiedCommissionMonths.add(m);
    }

    const isMonthPerformancePendingClose = Boolean(
      isUnfinalizedCompletedMonth || (m === 10 && targetYear === 2026 && isHistoryUnlockedPlaceholder)
    );
    const activeCommissionsNum = monthCommState.activeCommissionsEarned;

    breakdown.push({
      month: row.month,
      monthNumber: m,
      grossReturnPct: settledGrossPct,
      effectiveReturnPct: settledEffPct,
      startingBalance: startingBal.toNumber(),
      adjustedStartingBalance: adjustedStart.toNumber(),
      gain: settledGain.toNumber(),
      commissionsEarned: monthCommState.commissionsEarned,
      activeCommissionsEarned: activeCommissionsNum,
      displayCommissionsEarned: displayCommissionsEarned,
      commissionsUnavailable: isMonthCommissionUnavailable,
      isCommissionUnverified: isMonthCommissionUnavailable,
      hasSupersededCommissions: hasSupersededForMonth,
      verificationStatus: monthCommState.verificationStatus,
      statusText: monthCommState.statusText,
      isUnfinalizedCompletedMonth,
      performancePendingClose: isMonthPerformancePendingClose,
      pendingCloseLabel: null,
      pendingGrossReturnPct: isMonthPerformancePendingClose ? new Decimal(rawGrossPct).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber() : null,
      pendingEffectiveReturnPct: isMonthPerformancePendingClose ? new Decimal(rawEffPct).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber() : null,
      pendingGain: isMonthPerformancePendingClose ? roundMoney(gain).toNumber() : null,
      recurringDraw: decRecurringDraw.toNumber(),
      oneTimeWithdrawal: wds.toNumber(),
      pendingWithdrawal: pendingWds.toNumber(),
      deposits: deps.toNumber(),
      endingBalance: ending.toNumber(),
      isHistoricalCompleted,
      isOpenMonth,
      isProjection: !isHistoricalOrCurrent,
      isManual
    });

    cumulativeTwrPeriods.push({
      year: targetYear,
      monthNumber: m,
      openingBalance: startingBal.toNumber(),
      adjustedStartingBalance: adjustedStart.toNumber(),
      effectiveReturnPct: settledEffPct,
      tradingGain: settledGain.toNumber(),
      isSettled: Boolean(isHistoricalOrCurrent && (isHistoricalCompleted || (historyRow && isManual && !isOpenMonth)) && !isUnfinalizedCompletedMonth),
      isOpenMonth,
      isUnfinalizedCompletedMonth
    });

    // For compounding: Add commissions earned THIS month to NEXT month's starting balance
    // In an open month or when commissions are unverified, unclosed commission is NOT added into next month's starting balance
    balance = ending.add(displayCommissionsEarned);
  }

  // Carry settled balance & commissions cleanly across calendar year boundaries (e.g. 2026-12 -> 2027-01)
  // so summaryBalance, liveBase, and multi-year rollovers never freeze at December of targetYear.
  let postYearLiveBase = null;
  let postYearPrevMonthRow = null;
  let postYearPrevBreakdownRow = null;
  let postYearPrevMonthUnfinalized = null;

  if (currentYearIdx > targetYear) {
    let rollBalance = balance;
    let prevPeriodWasUnfinalized = unfinalizedCompletedMonths.includes(12);
    const prevToCurrentYear = currentMonthIdx === 1 ? currentYearIdx - 1 : currentYearIdx;
    const prevToCurrentMonth = currentMonthIdx === 1 ? 12 : currentMonthIdx - 1;

    for (let rollY = targetYear + 1; rollY <= currentYearIdx; rollY++) {
      const {
        depByMonth: rollDepByMonth,
        commDepByMonth: rollCommDepByMonth,
        wdByMonth: rollWdByMonth,
        drawFulfillmentByMonth: rollDrawFulfillmentByMonth
      } = aggregateInvestorCashflowsForYear({
        depositsSheet,
        withdrawalsSheet,
        internalId,
        investorIdSet,
        year: rollY,
        fallbackYear: targetYear
      });

      const rollReturnByMonth = new Map();
      (returnsSheet || []).forEach(r => {
        if (num(r.year ?? r.Year, -1) === rollY) {
          const rm = monthNum(r);
          if (rm >= 1 && rm <= 12) rollReturnByMonth.set(rm, r);
        }
      });

      const rollHistoryRecords = (historyTable || []).filter(r => {
        const rId = String(r.investor_id || r.investorid || "").trim().toLowerCase();
        return (rId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(rId))) && num(r.year) === rollY;
      });

      const maxRollM = rollY < currentYearIdx ? 12 : currentMonthIdx;
      for (let rollM = 1; rollM <= maxRollM; rollM++) {
        const rollStarted = !startDate ||
          (rollY > startDate.getUTCFullYear()) ||
          (rollY === startDate.getUTCFullYear() && rollM >= (startDate.getUTCMonth() + 1));

        const prevRollY = rollM === 1 ? rollY - 1 : rollY;
        const prevRollM = rollM === 1 ? 12 : rollM - 1;
        const wasPrevRollPreStart = Boolean(
          startDate &&
          (prevRollY < startDate.getUTCFullYear() ||
            (prevRollY === startDate.getUTCFullYear() && prevRollM < (startDate.getUTCMonth() + 1)))
        );

        if (!rollStarted) {
          rollBalance = new Decimal(0);
          prevPeriodWasUnfinalized = false;
          if (rollY === currentYearIdx && rollM === currentMonthIdx) {
            summaryBalance = new Decimal(0);
            postYearLiveBase = 0;
          }
          if (rollY === prevToCurrentYear && rollM === prevToCurrentMonth) {
            postYearPrevMonthRow = { monthNumber: rollM, grossReturnPct: 0 };
            postYearPrevBreakdownRow = { gain: 0, effectiveReturnPct: 0 };
            postYearPrevMonthUnfinalized = false;
          }
          continue;
        }

        if (wasPrevRollPreStart) {
          rollBalance = new Decimal(startCapital);
        }

        const rollRetRow = rollReturnByMonth.get(rollM);
        const rollGrossNum = num(rollRetRow?.gross_return_pct ?? rollRetRow?.grossreturn ?? rollRetRow?.grossreturnpct ?? rollRetRow?.return, 0);
        const rollGrossPct = new Decimal(rollGrossNum);
        const rollEffPct = rollGrossPct.mul(decSplitPct).div(100);

        const rollHistoryRow = rollHistoryRecords.find(hr => hr.month_number === rollM);
        const rollIsUnlockedPlaceholder = Boolean(rollHistoryRow && rollHistoryRow.locked === false);
        const rollIsManual = rollHistoryRow ? bool(rollHistoryRow.is_manual ?? rollHistoryRow.ismanual) : false;

        const rollCalendarState = evaluateMonthState(rollY, rollM, effectiveAsOfDate);
        const rollMonthState = evaluateMonthState(rollY, rollM, effectiveAsOfDate, { returnsList: returnsSheet, historyList: historyTable });
        const rollIsHistoricalCompleted = (rollMonthState === MonthState.HISTORICAL_SETTLED);
        const rollIsOpenMonth = (rollMonthState === MonthState.CURRENT_OPEN);

        const rollCutoverRow = (cutoverTable || []).find(c => {
          const cInvId = String(c.investor_id || c.investorid || '').trim().toLowerCase();
          return (cInvId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(cInvId))) &&
            num(c.year) === rollY &&
            num(c.month_number || c.month) === rollM;
        });
        const rollCutoverOpening = rollCutoverRow?.authorized_opening_balance ?? rollCutoverRow?.cutover_opening_balance;

        const rollIsProjectionVoidedPlaceholder = Boolean(
          rollIsUnlockedPlaceholder &&
          String(rollHistoryRow.notes || "").trim().toUpperCase().startsWith("PROJECTION_VOIDED")
        );
        const rollIsUnclosedOpenPlaceholder = Boolean(
          rollIsOpenMonth &&
          rollIsUnlockedPlaceholder &&
          !rollIsManual &&
          prevPeriodWasUnfinalized
        );
        const rollRawHistoryOpening = rollHistoryRow ? new Decimal(rollHistoryRow.opening_balance || 0) : new Decimal(0);
        const rollSanitizedHistoryOpening = (
          rollIsProjectionVoidedPlaceholder ||
          rollIsUnclosedOpenPlaceholder ||
          (wasPrevRollPreStart && rollRawHistoryOpening.eq(0) && startCapital > 0)
        )
          ? rollBalance
          : ((rollIsUnlockedPlaceholder && cumulativeUnverifiedComm.gt(0))
              ? Decimal.max(0, rollRawHistoryOpening.sub(cumulativeUnverifiedComm))
              : rollRawHistoryOpening);

        const rollStartingBal = (rollCutoverRow && rollCutoverOpening !== null && rollCutoverOpening !== undefined)
          ? new Decimal(rollCutoverOpening)
          : (rollHistoryRow ? rollSanitizedHistoryOpening : rollBalance);

        const rollDeps = new Decimal(rollDepByMonth[rollM] || 0);
        const rollWds = new Decimal(rollWdByMonth[rollM] || 0);
        const rollUseSettledHistoryCashflows = Boolean(
          rollHistoryRow && (rollIsHistoricalCompleted || (rollIsManual && !rollIsUnlockedPlaceholder))
        );
        const rollEffectiveDeps = rollUseSettledHistoryCashflows && rollHistoryRow.deposits !== null && rollHistoryRow.deposits !== undefined
          ? new Decimal(rollHistoryRow.deposits)
          : rollDeps;
        const rollEffectiveWds = rollUseSettledHistoryCashflows && rollHistoryRow.withdrawals !== null && rollHistoryRow.withdrawals !== undefined
          ? new Decimal(rollHistoryRow.withdrawals)
          : rollWds;

        const rollAdjustedStart = rollStartingBal.add(rollEffectiveDeps).sub(rollEffectiveWds);
        const rollFulfilledDraw = new Decimal(rollDrawFulfillmentByMonth[rollM] || 0);
        const rollEffectiveDrawToDeduct = Decimal.max(0, decRecurringDraw.sub(rollFulfilledDraw));

        let rollGain = new Decimal(0);
        let rollEnding = new Decimal(0);
        if (rollHistoryRow) {
          if (rollHistoryRow.manual_gain_amount !== null && rollHistoryRow.manual_gain_amount !== undefined) {
            rollGain = new Decimal(rollHistoryRow.manual_gain_amount || 0);
          } else {
            const rPct = (rollHistoryRow.manual_return_pct !== null && rollHistoryRow.manual_return_pct !== undefined)
              ? new Decimal(rollHistoryRow.manual_return_pct)
              : rollEffPct;
            rollGain = rollAdjustedStart.mul(rPct).div(100);
          }
          const rawRollEnding = new Decimal(rollHistoryRow.ending_balance || 0);
          rollEnding = rollIsProjectionVoidedPlaceholder
            ? Decimal.max(0, rollAdjustedStart.sub(rollEffectiveDrawToDeduct))
            : ((rollIsUnlockedPlaceholder && cumulativeUnverifiedComm.gt(0))
                ? Decimal.max(0, rawRollEnding.sub(cumulativeUnverifiedComm))
                : rawRollEnding);
        } else {
          rollGain = rollAdjustedStart.mul(rollEffPct).div(100);
          rollEnding = Decimal.max(0, rollAdjustedStart.add(rollGain).sub(rollEffectiveDrawToDeduct));
        }

        const rollExpectedZeroGainEnding = Decimal.max(0, rollAdjustedStart.sub(rollEffectiveDrawToDeduct));
        const rollIsCalendarCompletedUnfinalized = Boolean(
          rollCalendarState === MonthState.HISTORICAL_SETTLED &&
          !rollIsHistoricalCompleted &&
          !(rollHistoryRow && rollIsManual && !rollIsUnlockedPlaceholder)
        );
        const rollIsUnfinalizedCompletedMonth = Boolean(
          (rollIsCalendarCompletedUnfinalized && rollIsUnlockedPlaceholder) ||
          (rollIsHistoricalCompleted &&
            rollIsUnlockedPlaceholder &&
            (rollHistoryRow.manual_gain_amount === null || rollHistoryRow.manual_gain_amount === undefined) &&
            (rollHistoryRow.manual_return_pct === null || rollHistoryRow.manual_return_pct === undefined) &&
            rollEnding.sub(rollExpectedZeroGainEnding).abs().lt(0.05) &&
            rollGain.abs().gt(0.05))
        );
        prevPeriodWasUnfinalized = Boolean(rollIsUnfinalizedCompletedMonth || rollIsCalendarCompletedUnfinalized);

        const rollRawEffPct = (rollIsManual && rollHistoryRow && rollHistoryRow.manual_return_pct !== null && rollHistoryRow.manual_return_pct !== undefined
          ? new Decimal(rollHistoryRow.manual_return_pct)
          : rollEffPct).toNumber();
        let rollSettledGain = rollGain;
        let rollSettledEffPct = rollRawEffPct;
        if ((rollIsOpenMonth && !(rollHistoryRow && rollIsManual && !rollIsUnlockedPlaceholder)) || rollIsUnfinalizedCompletedMonth) {
          rollSettledGain = new Decimal(0);
          rollSettledEffPct = 0;
          rollEnding = rollExpectedZeroGainEnding;
        }

        summaryBalance = rollEnding;

        cumulativeTwrPeriods.push({
          year: rollY,
          monthNumber: rollM,
          openingBalance: rollStartingBal.toNumber(),
          adjustedStartingBalance: rollAdjustedStart.toNumber(),
          effectiveReturnPct: rollSettledEffPct,
          tradingGain: rollSettledGain.toNumber(),
          isSettled: Boolean(rollIsHistoricalCompleted && !rollIsUnfinalizedCompletedMonth),
          isOpenMonth: rollIsOpenMonth,
          isUnfinalizedCompletedMonth: rollIsUnfinalizedCompletedMonth
        });

        const {
          commissionsEarned: rollCommsEarned,
          prematureCommissionsForMonth: rollPrematureComms,
          hasSupersededForMonth: rollHasSuperseded,
          activeCommsCount: rollActiveCommsCount
        } = computeMonthCommissions(rollY, rollM, rollCommDepByMonth[rollM], rollReturnByMonth);
        const rollReturnLocked = rollRetRow ? bool(rollRetRow.locked) : false;
        const rollHistLocked = rollHistoryRow ? bool(rollHistoryRow.locked) : true;
        const rollCommState = resolveMonthCommissionDisplayState({
          commissionsEarned: rollCommsEarned,
          prematureCommissionsForMonth: rollPrematureComms,
          hasSupersededForMonth: rollHasSuperseded,
          activeCommsCount: rollActiveCommsCount,
          hasCommDeposit: Boolean(rollCommDepByMonth[rollM]),
          returnRow: rollRetRow || null,
          historyRow: rollHistoryRow,
          isReturnLocked: rollReturnLocked,
          isHistoryLocked: rollHistLocked,
          isHistoricalCompleted: rollIsHistoricalCompleted,
          isOpenMonth: rollIsOpenMonth,
          isUnfinalizedCompletedMonth: rollIsUnfinalizedCompletedMonth,
          isCalendarCompletedUnfinalized: rollIsCalendarCompletedUnfinalized,
          isManualHistory: rollIsManual,
          isHistoryUnlockedPlaceholder: rollIsUnlockedPlaceholder
        });
        const rollDisplayComms = rollCommState.displayCommissionsEarned;
        if (rollPrematureComms.gt(0)) {
          cumulativeUnverifiedComm = cumulativeUnverifiedComm.add(rollPrematureComms);
        }

        rollBalance = rollEnding.add(rollDisplayComms);
        if (rollY === currentYearIdx && rollM === currentMonthIdx) {
          postYearLiveBase = rollAdjustedStart.toNumber();
        }
        if (rollY === prevToCurrentYear && rollM === prevToCurrentMonth) {
          postYearPrevMonthRow = { monthNumber: rollM, grossReturnPct: rollGrossNum };
          postYearPrevBreakdownRow = { gain: rollSettledGain.toNumber(), effectiveReturnPct: rollSettledEffPct };
          postYearPrevMonthUnfinalized = rollIsUnfinalizedCompletedMonth;
        }
      }
    }
  }

  // Future-start accounts (startDate after the current accounting month, e.g. Dec 1 viewed in Nov)
  // have not started any accounting period yet and must report $0 currentBalance, matching breakdown.
  const hasStartedByAsOf = !startDate ||
    (currentYearIdx > startDate.getUTCFullYear()) ||
    (currentYearIdx === startDate.getUTCFullYear() && currentMonthIdx >= (startDate.getUTCMonth() + 1));
  if (!hasStartedByAsOf) {
    summaryBalance = new Decimal(0);
  }

  // 6. Live Performance Dollar Gains & Canonical Account Performance (Net Investor Share)
  const currentMonthBreakdown = currentYearIdx === targetYear ? breakdown.find(r => r.monthNumber === currentMonthIdx) : null;
  const liveBase = postYearLiveBase !== null
    ? postYearLiveBase
    : (currentMonthBreakdown ? (currentMonthBreakdown.adjustedStartingBalance ?? 0) : (summaryBalance ? summaryBalance.toNumber() : 0));
  const investorYtdPct = investorCompoundedYtd.sub(1).mul(100).toNumber();

  const safeLive = { ...(live || {}) };
  const lastMonthNum = currentMonthIdx === 1 ? 12 : currentMonthIdx - 1;
  const lastMonthRow = postYearPrevMonthRow || monthlyHistory.find(r => r.monthNumber === lastMonthNum);
  const lastBreakdownRow = postYearPrevBreakdownRow || breakdown.find(r => r.monthNumber === lastMonthNum);

  const lastMonthPctNum = lastMonthRow ? Number(lastMonthRow.grossReturnPct || 0) : 0;
  safeLive.lastMonth = `${lastMonthPctNum >= 0 ? "+" : ""}${lastMonthPctNum.toFixed(2)}%`;

  // Strictly isolate Today, This Week, and This Month (never copy This Week into This Month).
  const weekPctVal = safeLive.week !== null && safeLive.week !== undefined && safeLive.week !== "" && safeLive.week !== "N/A" && safeLive.week !== "-" ? pctToNum(safeLive.week) : null;
  const monthPctVal = safeLive.month !== null && safeLive.month !== undefined && safeLive.month !== "" && safeLive.month !== "N/A" && safeLive.month !== "-" ? pctToNum(safeLive.month) : null;

  // Multiplier for investor split (e.g. 50% split -> 0.50)
  const decSplitMultiplier = new Decimal(splitPct || 0).div(100);

  const hasTodayData = safeLive.today !== null && safeLive.today !== undefined && safeLive.today !== "" && safeLive.today !== "N/A" && safeLive.today !== "-";
  const hasWeekData = weekPctVal !== null;
  const hasMonthData = monthPctVal !== null;
  const hasYearData = safeLive.year !== null && safeLive.year !== undefined && safeLive.year !== "" && safeLive.year !== "N/A" && safeLive.year !== "-";

  const todayGrossPct = hasTodayData ? pctToNum(safeLive.today) : null;
  const weekGrossPct = weekPctVal;
  const monthGrossPct = monthPctVal;
  const lastMonthGrossPct = lastMonthPctNum;
  const yearGrossPct = hasYearData ? pctToNum(safeLive.year) : null;

  // Cross-period tunneling safeguard:
  // Note: Never use equality of period returns alone as proof of a scraper defect (e.g. Today can legitimately equal Week on Monday).
  // Cross-row scraper tunneling is proven when daily/weekly return erroneously copies multi-month cumulative annual return.
  const isTodayCorrupted = !hasTodayData || (currentMonthIdx > 1 && todayGrossPct !== null && yearGrossPct !== null && todayGrossPct === yearGrossPct && Math.abs(todayGrossPct) >= 5);
  const isWeekCorrupted = !hasWeekData || (currentMonthIdx > 1 && weekGrossPct !== null && yearGrossPct !== null && weekGrossPct === yearGrossPct && Math.abs(weekGrossPct) >= 5);
  const isMonthCorrupted = !hasMonthData || (currentMonthIdx > 1 && monthGrossPct !== null && yearGrossPct !== null && monthGrossPct === yearGrossPct && Math.abs(monthGrossPct) >= 5);

  const monthNames = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const isLastMonthUnfinalized = postYearPrevMonthUnfinalized !== null
    ? postYearPrevMonthUnfinalized
    : unfinalizedCompletedMonths.includes(lastMonthNum);
  const hasSettledYtdPerformance = settledPerformanceMonths.length > 0;
  const hasUnverifiedYtdMonths = (
    unfinalizedCompletedMonths.length > 0 ||
    unlockedReturnPerfMonths.length > 0 ||
    unlockedHistoryPerfMonths.length > 0
  );
  const startMonthInTargetYear = startDate
    ? (startDate.getUTCFullYear() < targetYear ? 1 : (startDate.getUTCFullYear() > targetYear ? 13 : (startDate.getUTCMonth() + 1)))
    : 1;
  const activeCompletedMonthsLimit = currentYearIdx > targetYear ? 12 : (currentMonthIdx - 1);
  const hasCompletedMonthSinceStart = startMonthInTargetYear <= activeCompletedMonthsLimit;
  const isYtdUnfinalized = Boolean(!hasSettledYtdPerformance && (hasUnverifiedYtdMonths || hasCompletedMonthSinceStart));
  const lastSettledPerfMonthIdx = hasSettledYtdPerformance ? Math.max(...settledPerformanceMonths) : 0;
  const lastSettledPerfMonthName = monthNames[lastSettledPerfMonthIdx] || null;
  const pendingPerfMonthNames = unfinalizedCompletedMonths.map(m => monthNames[m]).filter(Boolean);
  const unlockedReturnPerfMonthNames = unlockedReturnPerfMonths.map(m => monthNames[m]).filter(Boolean);
  const hasProvisionalYtdMonths = unlockedReturnPerfMonths.length > 0 || unlockedHistoryPerfMonths.length > 0;
  const ytdVerificationStatus = isYtdUnfinalized
    ? "UNVERIFIED"
    : (!hasSettledYtdPerformance
        ? "OPEN_FIRST_PERIOD"
        : (hasProvisionalYtdMonths ? "PROVISIONAL_PENDING_VALIDATION" : "SETTLED"));
  const ytdProvisionalNote = hasProvisionalYtdMonths
    ? (unlockedReturnPerfMonthNames.length > 0
        ? `Provisional — pending month-close validation (${unlockedReturnPerfMonthNames.join(", ")} unlocked)`
        : "Provisional — pending month-close validation")
    : null;
  const hasStartedInTargetYearYet = !startDate ||
    (currentYearIdx > startDate.getUTCFullYear()) ||
    (currentYearIdx === startDate.getUTCFullYear() && currentMonthIdx >= (startDate.getUTCMonth() + 1));
  const ytdBasePeriodLabel = hasSettledYtdPerformance
    ? (hasUnfinalizedCompletedMonth && pendingPerfMonthNames.length > 0
        ? `Through ${lastSettledPerfMonthName} ${targetYear} (${pendingPerfMonthNames.join(", ")} close pending)`
        : `Through ${lastSettledPerfMonthName} ${targetYear}`)
    : (!isYtdUnfinalized
        ? (hasStartedInTargetYearYet
            ? `First month open (${monthNames[currentMonthIdx]} ${currentYearIdx})`
            : `Starts ${monthNames[startDate.getUTCMonth() + 1]} ${startDate.getUTCFullYear()}`)
        : null);
  const ytdPerformanceScopeLabel = ytdBasePeriodLabel;

  // Canonical Net Dollar Earnings
  const todayNetDollar = (hasTodayData && todayGrossPct !== null) ? new Decimal(liveBase || 0).mul(todayGrossPct).div(100).mul(decSplitMultiplier).toNumber() : null;
  const weekNetDollar = (hasWeekData && weekGrossPct !== null) ? new Decimal(liveBase || 0).mul(weekGrossPct).div(100).mul(decSplitMultiplier).toNumber() : null;
  const monthNetDollar = (hasMonthData && monthGrossPct !== null) ? new Decimal(liveBase || 0).mul(monthGrossPct).div(100).mul(decSplitMultiplier).toNumber() : null;
  const lastMonthNetDollar = lastBreakdownRow ? (lastBreakdownRow.gain || 0) : new Decimal(liveBase || 0).mul(lastMonthGrossPct).div(100).mul(decSplitMultiplier).toNumber();
  const yearNetDollar = totalGain ? totalGain.toNumber() : 0;

  // Canonical Net Return Percentages
  const todayNetPct = (hasTodayData && todayGrossPct !== null) ? new Decimal(todayGrossPct).mul(decSplitMultiplier).toNumber() : null;
  const weekNetPct = (hasWeekData && weekGrossPct !== null) ? new Decimal(weekGrossPct).mul(decSplitMultiplier).toNumber() : null;
  const monthNetPct = (hasMonthData && monthGrossPct !== null) ? new Decimal(monthGrossPct).mul(decSplitMultiplier).toNumber() : null;
  const lastMonthNetPct = lastBreakdownRow ? lastBreakdownRow.effectiveReturnPct : new Decimal(lastMonthGrossPct).mul(decSplitMultiplier).toNumber();
  const yearNetPct = investorYtdPct;

  const FAIL_CLOSED_TEXT = "Temporarily unavailable while being verified";

  const liveDollarGains = {
    today: isTodayCorrupted ? null : todayNetDollar,
    week: isWeekCorrupted ? null : weekNetDollar,
    month: isMonthCorrupted ? null : monthNetDollar,
    lastMonth: isLastMonthUnfinalized ? null : lastMonthNetDollar,
    year: isYtdUnfinalized ? null : yearNetDollar
  };

  const fundPerformance = {
    today: isTodayCorrupted
      ? { grossReturnPct: null, label: FAIL_CLOSED_TEXT, unavailable: true, statusText: FAIL_CLOSED_TEXT }
      : { grossReturnPct: todayGrossPct, label: safeLive.today || "+0.00%" },
    week: isWeekCorrupted
      ? { grossReturnPct: null, label: FAIL_CLOSED_TEXT, unavailable: true, statusText: FAIL_CLOSED_TEXT }
      : { grossReturnPct: weekGrossPct, label: safeLive.week || "+0.00%" },
    month: isMonthCorrupted
      ? { grossReturnPct: null, label: FAIL_CLOSED_TEXT, unavailable: true, statusText: FAIL_CLOSED_TEXT }
      : { grossReturnPct: monthGrossPct, label: safeLive.month || "+0.00%" },
    lastMonth: isLastMonthUnfinalized
      ? { grossReturnPct: null, label: FAIL_CLOSED_TEXT, unavailable: true, statusText: FAIL_CLOSED_TEXT }
      : { grossReturnPct: lastMonthGrossPct, label: safeLive.lastMonth || "+0.00%" },
    year: (isYtdUnfinalized || !hasYearData)
      ? { grossReturnPct: null, label: FAIL_CLOSED_TEXT, unavailable: true, statusText: FAIL_CLOSED_TEXT }
      : { grossReturnPct: yearGrossPct, label: safeLive.year || "+0.00%" }
  };

  const accountPerformance = {
    splitPct,
    today: isTodayCorrupted
      ? { netDollar: null, netReturnPct: null, unavailable: true, verificationStatus: "UNVERIFIED", statusText: FAIL_CLOSED_TEXT }
      : { netDollar: todayNetDollar, netReturnPct: todayNetPct },
    week: isWeekCorrupted
      ? { netDollar: null, netReturnPct: null, unavailable: true, verificationStatus: "UNVERIFIED", statusText: FAIL_CLOSED_TEXT }
      : { netDollar: weekNetDollar, netReturnPct: weekNetPct },
    month: isMonthCorrupted
      ? { netDollar: null, netReturnPct: null, unavailable: true, verificationStatus: "UNVERIFIED", statusText: FAIL_CLOSED_TEXT }
      : { netDollar: monthNetDollar, netReturnPct: monthNetPct },
    lastMonth: isLastMonthUnfinalized
      ? { netDollar: null, netReturnPct: null, unavailable: true, verificationStatus: "UNVERIFIED", statusText: FAIL_CLOSED_TEXT }
      : { netDollar: lastMonthNetDollar, netReturnPct: lastMonthNetPct },
    year: isYtdUnfinalized
      ? { netDollar: null, netReturnPct: null, unavailable: true, verificationStatus: "UNVERIFIED", statusText: FAIL_CLOSED_TEXT, verifiedLockedNetDollar: yearNetDollar, verifiedLockedNetReturnPct: yearNetPct }
      : { netDollar: yearNetDollar, netReturnPct: yearNetPct, verificationStatus: ytdVerificationStatus, isProvisional: hasProvisionalYtdMonths, scopeLabel: ytdPerformanceScopeLabel, diagnosticNote: ytdProvisionalNote, settledThroughMonth: lastSettledPerfMonthName, pendingCloseMonths: pendingPerfMonthNames, unlockedIncludedMonths: unlockedReturnPerfMonthNames }
  };

  // 7. Overall Performance & Cumulative Contributed Cash (Total Deposits)
  // Authoritative Client Policy (Josh Aug 2026):
  // Total Deposits = sum of qualifying ADDITIONAL EXTERNAL CASH DEPOSIT transactions within applicable reporting period.
  // Excludes: starting capital, cutovers, commissions, internal adjustments, VOID/cancelled records.
  const myIdSet = new Set([
    internalId,
    investor.id,
    investor.portalusername,
    investor.portal_username,
    investor.username,
    investor.email,
    investor.portal_email,
    investor.investorsinvestorid,
    investor.investorid,
    ...investorAccounts.map(a => String(a.id || "").trim())
  ].filter(Boolean).map(s => String(s).trim().toLowerCase()));

  const myDeposits = (depositsSheet || []).filter(r => {
    const rId = String(r.investorid ?? r.investor_id ?? r.id ?? "").trim().toLowerCase();
    const rAccId = String(r.account_id ?? r.accountid ?? "").trim().toLowerCase();
    return myIdSet.has(rId) || (rAccId && myIdSet.has(rAccId));
  });

  const myWithdrawals = (withdrawalsSheet || []).filter(r => {
    const rId = String(r.investorid ?? r.investor_id ?? r.id ?? "").trim().toLowerCase();
    const rAccId = String(r.account_id ?? r.accountid ?? "").trim().toLowerCase();
    return myIdSet.has(rId) || (rAccId && myIdSet.has(rAccId));
  });

  // Authoritative Lifetime Settled Withdrawals (Josh confirmed Sep 2026):
  // Scope starts at account activation, includes qualifying withdrawals across ALL calendar years,
  // includes current open month immediately once settled (Completed or Approved), excludes pending/cancelled.
  const lifetimeWithdrawalsResult = calculateLifetimeSettledWithdrawals({
    withdrawalRows: myWithdrawals,
    accountStartDate: startDate,
    asOfDate: effectiveAsOfDate
  });

  // Authoritative Total External Cash Sent (includes HISTORICAL_PROVENANCE + NEW_CASH).
  // This is the denominator for Total Performance % and the Total Deposits display value.
  // It does NOT include starting_capital, commissions, VOID, or CANCELLED records.
  const totalExternalCashResult = calculateTotalExternalCash({
    depositRows: myDeposits,
    accountStartDate: startDate
    // No targetYear/maxMonth filter — lifetime total, all confirmed records
  });

  // YTD balance-affecting deposits (NEW_CASH only, current year, up to current month)
  // Used as the effectiveCashIn/externalDepositsYtd display value.
  const effectiveCashIn = calculateBalanceAffectingDeposits({
    depositRows: myDeposits,
    targetYear,
    maxMonth: currentYearIdx > targetYear ? 12 : currentMonthIdx,
    accountStartDate: startDate
  });

  // 3-State Provenance Completeness Determination:
  // - COMPLETE: explicitly certified by admin on the account(s).
  // - PARTIAL: at least one confirmed external cash deposit exists, but funding completeness is NOT certified.
  // - UNKNOWN: no confirmed external cash records exist.
  const targetAccounts = activeAccounts.length > 0 ? activeAccounts : investorAccounts;
  const isExplicitlyComplete = targetAccounts.length > 0 && targetAccounts.every(a => {
    const s = String(a.external_cash_provenance_status || a.externalcashprovenancestatus || '').toUpperCase();
    return s === 'COMPLETE';
  });

  let provenanceCompletenessStatus = 'UNKNOWN';
  if (isExplicitlyComplete && totalExternalCashResult.hasConfirmedRecords) {
    provenanceCompletenessStatus = 'COMPLETE';
  } else if (totalExternalCashResult.hasConfirmedRecords && totalExternalCashResult.total > 0) {
    provenanceCompletenessStatus = 'PARTIAL';
  } else {
    provenanceCompletenessStatus = 'UNKNOWN';
  }

  const primaryAccount = targetAccounts[0] || {};
  const provenanceCertifiedAt = primaryAccount.provenance_certified_at || primaryAccount.provenancecertifiedat || null;
  const provenanceCertifiedBy = primaryAccount.provenance_certified_by || primaryAccount.provenancecertifiedby || null;
  const provenanceCertificationNotes = primaryAccount.provenance_certification_notes || primaryAccount.provenancecertificationnotes || null;

  // Build the lifetime performance calculation using the authoritative path.
  // FAIL-CLOSED: Total Performance is ONLY calculated if provenanceCompletenessStatus is COMPLETE.
  const lifetimePerf = calculateLifetimePerformance({
    totalExternalCashSent: totalExternalCashResult.total,
    hasConfirmedExternalCashRecords: totalExternalCashResult.hasConfirmedRecords,
    currentBalance: summaryBalance.toNumber(),
    provenanceCompletenessStatus
  });

  const totalPerformanceDollar = lifetimePerf.totalPerformanceDollar;
  const totalPerformancePct = lifetimePerf.totalPerformancePct;
  const contributedBasis = lifetimePerf.contributedBasis;
  const cumulativeTwr = calculateCumulativeTimeWeightedReturn({
    settledMonthlyPeriods: cumulativeTwrPeriods
  });

  // Build unified commission rules/shares list
  const unifiedSharesTable = [];
  (commissionSharesTable || []).forEach(s => {
    unifiedSharesTable.push({
      id: s.id,
      source_investor_id: String(s.source_investor_id || s.investor_id || s.investorid || '').trim(),
      source_account_id: s.source_account_id ? String(s.source_account_id).trim() : null,
      recipient_investor_id: String(s.recipient_investor_id || s.recipient_id || s.recipientid || '').trim(),
      commission_percent: num(s.commission_percent || s.percent),
      effective_start_date: s.effective_start_date || '2000-01-01',
      effective_end_date: s.effective_end_date || null,
      status: String(s.status || 'active').toLowerCase()
    });
  });
  (commissionRulesTable || []).forEach(r => {
    const srcId = String(r.source_investor_id || r.investor_id || r.investorid || '').trim();
    const recId = String(r.recipient_investor_id || r.recipient_id || r.recipientid || '').trim();
    const accId = r.source_account_id || r.account_id || r.accountid;
    const pct = num(r.commission_percent || r.percent);
    if (srcId && recId && pct > 0) {
      unifiedSharesTable.push({
        id: r.id,
        source_investor_id: srcId,
        source_account_id: accId ? String(accId).trim() : null,
        recipient_investor_id: recId,
        commission_percent: pct,
        effective_start_date: r.effective_start_date || r.created_at || r.createdat || '2000-01-01',
        effective_end_date: r.effective_end_date || null,
        status: String(r.status || 'active').toLowerCase()
      });
    }
  });

  // 8. Commission Earnings
  // investorIdSet initialized at startup

  const activeFundEarnings = (commissionEarningsTable || []).filter(r => {
    const st = String(r.status || '').trim().toUpperCase();
    return st !== "SUPERSEDED" && st !== "VOID";
  });

  const myEarnings = activeFundEarnings.filter(r => {
    const recId = String(r.recipient_id || r.recipientid || r.recipient_investor_id || '').trim().toLowerCase();
    return investorIdSet.has(recId);
  });

  let latestInvestorCommMonth = 0;
  if (myEarnings.length > 0) {
    const thisYearEarnings = myEarnings.filter(r => num(r.year) === targetYear);
    if (thisYearEarnings.length > 0) {
      latestInvestorCommMonth = Math.max(...thisYearEarnings.map(e => num(e.month_number)));
    }
  }
  const manualCommMonths = Object.keys(commDepByMonth).map(Number);
  if (manualCommMonths.length > 0) {
    latestInvestorCommMonth = Math.max(latestInvestorCommMonth, ...manualCommMonths);
  }

  // Find latest published gross return month from returnsSheet / monthly_returns
  let latestFundReturnMonth = 0;
  if (returnsSheet && returnsSheet.length > 0) {
    const publishedReturns = returnsSheet.filter(r => num(r.year || r.Year) === targetYear && num(r.grossreturn || r.grossreturnpct || r.gross_return_pct || r.return, 0) !== 0);
    if (publishedReturns.length > 0) {
      latestFundReturnMonth = Math.max(...publishedReturns.map(r => monthNum(r)));
    }
  }

  // Completed & finalized month cutoff for commission cards:
  // Monthly card represents the last completed/finalized earning month (excluding open/unfinalized periods).
  // In January of a new year (e.g. Jan 2027), cross-year display shows prior-year December (Dec 2026)
  // once December is finalized & locked; otherwise fails closed pending close verification.
  // Booked YTD sums active commission records strictly within targetYear through lastCompletedMonth.
  const lastCompletedMonth = getLastCompletedMonth(targetYear, effectiveAsOfDate);
  const isCrossYearJanuaryDisplay = lastCompletedMonth === 0 && targetYear === currentYearIdx && currentMonthIdx === 1;
  const displayCommYear = isCrossYearJanuaryDisplay ? (targetYear - 1) : targetYear;
  const displayCommMonthIdx = isCrossYearJanuaryDisplay ? 12 : lastCompletedMonth;
  const displayCommMonthName = monthNames[displayCommMonthIdx] || "N/A";
  const capitalizedCommYear = displayCommMonthIdx === 12 ? (displayCommYear + 1) : displayCommYear;
  const capitalizedCommMonthIdx = displayCommMonthIdx > 0 ? (displayCommMonthIdx === 12 ? 1 : displayCommMonthIdx + 1) : 0;
  const capitalizedCommMonthName = monthNames[capitalizedCommMonthIdx] || "N/A";
  const commActivityMonthName = displayCommMonthName;
  const bookedCommAttributionLabel = (displayCommMonthName !== "N/A" && capitalizedCommMonthName !== "N/A")
    ? `${displayCommMonthName} ${displayCommYear} commission — capitalized in ${capitalizedCommMonthName}`
    : (displayCommMonthName !== "N/A" ? `${displayCommMonthName} ${displayCommYear} commission` : null);

  const priorDecYear = targetYear - 1;
  const priorDecReturnRow = (targetYear > CONFIG.defaultFundYear)
    ? (returnsSheet || []).find(r => num(r.year ?? r.Year, -1) === priorDecYear && monthNum(r) === 12) || null
    : null;
  const priorDecHistRow = (targetYear > CONFIG.defaultFundYear)
    ? (historyTable || []).find(h => {
        const hId = String(h.investor_id || h.investorid || "").trim().toLowerCase();
        return (hId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(hId))) &&
          num(h.year) === priorDecYear &&
          num(h.month_number) === 12;
      }) || null
    : null;
  const isPriorDecReturnLocked = priorDecReturnRow ? bool(priorDecReturnRow.locked) : false;
  const isPriorDecHistLocked = priorDecHistRow ? bool(priorDecHistRow.locked) : true;
  const isPriorDecFinalizedLocked = Boolean(priorDecReturnRow && isPriorDecReturnLocked && isPriorDecHistLocked);
  const priorDecReturnMap = priorDecReturnRow ? new Map([[12, priorDecReturnRow]]) : new Map();

  let commissionsEarnedYear = new Decimal(0);
  let commissionsEarnedMonth = new Decimal(0);
  let fundBookedCommissionsEarnedYear = new Decimal(0);
  let fundBookedCommissionsEarnedMonth = new Decimal(0);
  let priorYearDecCommAmount = new Decimal(0);

  activeFundEarnings.forEach(e => {
    const eYear = num(e.year);
    const eMonth = num(e.month_number);
    if (eYear === targetYear) {
      const monthCommState = monthCommissionStateByMonth.get(eMonth);
      const isCompletedFinalizedMonth = (
        ((targetYear < currentYearIdx) || (targetYear === currentYearIdx && eMonth <= lastCompletedMonth)) &&
        eMonth >= 1 &&
        !unfinalizedCompletedMonths.includes(eMonth) &&
        (!monthCommState || monthCommState.isBookable)
      );
      if (isCompletedFinalizedMonth && !isPrematureCommissionRecord(e, targetYear, eMonth)) {
        const amt = roundMoney(e.amount);
        fundBookedCommissionsEarnedYear = fundBookedCommissionsEarnedYear.add(amt);
        if (!isCrossYearJanuaryDisplay && eMonth === displayCommMonthIdx) {
          fundBookedCommissionsEarnedMonth = fundBookedCommissionsEarnedMonth.add(amt);
        }
      }
    } else if (isCrossYearJanuaryDisplay && eYear === displayCommYear && eMonth === 12) {
      if (isPriorDecFinalizedLocked && !isPrematureCommissionRecord(e, displayCommYear, 12, priorDecReturnMap)) {
        fundBookedCommissionsEarnedMonth = fundBookedCommissionsEarnedMonth.add(roundMoney(e.amount));
      }
    }
  });
  
  const grouped = {};

  const investorMap = new Map();
  (rawInvestors || []).forEach(i => {
    if (i.id) investorMap.set(String(i.id).toLowerCase(), i);
    if (i.portal_username) investorMap.set(String(i.portal_username).toLowerCase(), i);
    if (i.portalusername) investorMap.set(String(i.portalusername).toLowerCase(), i);
    if (i.investorid) investorMap.set(String(i.investorid).toLowerCase(), i);
    if (i.investorsinvestorid) investorMap.set(String(i.investorsinvestorid).toLowerCase(), i);
  });

  if (myEarnings.length > 0) {
    myEarnings.forEach(e => {
      const eYear = num(e.year);
      const eMonth = num(e.month_number);

      // Accumulate prior-year December capitalized commission for January row display
      if (targetYear > CONFIG.defaultFundYear && eYear === priorDecYear && eMonth === 12 && isPriorDecFinalizedLocked) {
        if (!isPrematureCommissionRecord(e, priorDecYear, 12, priorDecReturnMap)) {
          priorYearDecCommAmount = priorYearDecCommAmount.add(roundMoney(e.amount));
        }
      }

      const isTargetYearCompleted = (
        eYear === targetYear &&
        ((targetYear < currentYearIdx) || (targetYear === currentYearIdx && eMonth <= lastCompletedMonth)) &&
        eMonth >= 1 &&
        !unfinalizedCompletedMonths.includes(eMonth) &&
        (!monthCommissionStateByMonth.get(eMonth) || monthCommissionStateByMonth.get(eMonth).isBookable)
      );
      const isCrossYearDecMatch = (
        isCrossYearJanuaryDisplay &&
        eYear === displayCommYear &&
        eMonth === 12 &&
        isPriorDecFinalizedLocked
      );

      if (isTargetYearCompleted || isCrossYearDecMatch) {
        const retMapForRow = isCrossYearDecMatch ? priorDecReturnMap : returnRowByMonth;
        if (isPrematureCommissionRecord(e, eYear, eMonth, retMapForRow)) {
          if (eYear === targetYear) unverifiedCommissionMonths.add(eMonth);
          return;
        }
        const amt = roundMoney(e.amount);
        if (isTargetYearCompleted) {
          commissionsEarnedYear = commissionsEarnedYear.add(amt);
        }
        if (eYear === displayCommYear && eMonth === displayCommMonthIdx) {
          commissionsEarnedMonth = commissionsEarnedMonth.add(amt);
        }

        const rawSourceId = e.source_investor_id ? String(e.source_investor_id).trim() : "";
        const isManualAdjustmentRow = !rawSourceId || String(e.calculation_version || "").toLowerCase().includes("owner_directed");
        const sourceId = isManualAdjustmentRow ? "__owner_directed_adjustment__" : rawSourceId;

        if (!grouped[sourceId]) {
          if (isManualAdjustmentRow) {
            grouped[sourceId] = {
              sourceName: "Owner-Directed Manual Adjustment",
              sourceBalance: undefined,
              eligibleCapital: undefined,
              percent: "Manual Adj.",
              monthAmount: 0,
              yearAmount: 0
            };
          } else {
            const sid = String(sourceId).toLowerCase();
            const sourceInvestor = investorMap.get(sid) || {};
            const firstName = String(sourceInvestor.first_name || sourceInvestor.firstname || "").trim();
            const lastName = String(sourceInvestor.last_name || sourceInvestor.lastname || "").trim();
            const name = [firstName, lastName].filter(Boolean).join(" ") || String(sourceInvestor.name || sourceId).trim();
            
            const sourceIdSet = new Set([
              sourceId,
              sourceInvestor.id,
              sourceInvestor.portal_username,
              sourceInvestor.portalusername,
              sourceInvestor.investorid
            ].filter(Boolean).map(s => String(s).trim().toLowerCase()));

            let percent = 0;
            const share = getApplicableCommissionShare({
              shares: unifiedSharesTable,
              year: displayCommYear,
              month: displayCommMonthIdx,
              sourceIdSet,
              recipientIdSet: investorIdSet
            });
            if (share) percent = share.commission_percent;

            let sourceBalance = 0;
            const sourceAccs = accounts.filter(a => sourceIdSet.has(String(a.investor_id || a.id || '').trim().toLowerCase()));
            sourceAccs.forEach(acc => {
              const srcHist = (historyTable || []).filter(h => 
                sourceIdSet.has(String(h.investor_id || h.investorid || '').trim().toLowerCase()) && 
                num(h.year) === displayCommYear && 
                num(h.month_number) <= displayCommMonthIdx
              ).sort((a, b) => num(b.month_number) - num(a.month_number))[0];

              if (srcHist && num(srcHist.opening_balance) > 0) {
                // Truthful commission basis: eligible capital that generated trading profits
                sourceBalance += (num(srcHist.opening_balance) + num(srcHist.deposits || 0) - num(srcHist.withdrawals || 0));
              } else if (srcHist && num(srcHist.ending_balance) > 0) {
                sourceBalance += num(srcHist.ending_balance);
              } else {
                sourceBalance += num(acc.starting_capital || acc.capital || acc.Amount, 0);
              }
            });

            grouped[sourceId] = {
              sourceName: name,
              sourceBalance: sourceBalance,
              eligibleCapital: sourceBalance,
              percent: percent,
              monthAmount: 0,
              yearAmount: 0
            };
          }
        }
        if (isTargetYearCompleted) {
          grouped[sourceId].yearAmount = roundMoney(new Decimal(grouped[sourceId].yearAmount || 0).add(amt)).toNumber();
        }
        if (eYear === displayCommYear && eMonth === displayCommMonthIdx) {
          grouped[sourceId].monthAmount = roundMoney(new Decimal(grouped[sourceId].monthAmount || 0).add(amt)).toNumber();
        }
      }
    });
  } else if (displayCommMonthIdx > 0) {
    // Authoritative Single Source of Truth:
    // Never fabricate commission dollar amounts when commission_earnings has 0 rows for this recipient.
    const myShares = getApplicableCommissionShares({
      shares: unifiedSharesTable,
      year: displayCommYear,
      month: displayCommMonthIdx,
      recipientIdSet: investorIdSet
    });
    
    myShares.forEach(share => {
      const sourceId = share.source_investor_id;
      const sourceInvestor = rawInvestors.find(i => {
        const sid = String(sourceId).toLowerCase();
        return String(i.id || '').toLowerCase() === sid ||
               String(i.portal_username || i.portalusername || '').toLowerCase() === sid ||
               String(i.investorid || i.investorsinvestorid || '').toLowerCase() === sid;
      }) || {};

      // Enforce source investor start_date before listing an active share in displayCommMonthIdx
      const srcStartStr = String(sourceInvestor.start_date ?? sourceInvestor.opendate ?? sourceInvestor.startdate ?? "");
      if (srcStartStr) {
        const srcStart = new Date(srcStartStr);
        if (!isNaN(srcStart.getTime())) {
          const srcStartedInDisplayMonth =
            displayCommYear > srcStart.getUTCFullYear() ||
            (displayCommYear === srcStart.getUTCFullYear() && displayCommMonthIdx >= (srcStart.getUTCMonth() + 1));
          if (!srcStartedInDisplayMonth) return;
        }
      }

      const firstName = String(sourceInvestor.first_name || sourceInvestor.firstname || "").trim();
      const lastName = String(sourceInvestor.last_name || sourceInvestor.lastname || "").trim();
      const name = [firstName, lastName].filter(Boolean).join(" ") || String(sourceInvestor.name || sourceId).trim();

      const sourceIdSet = new Set([
        sourceId,
        sourceInvestor.id,
        sourceInvestor.portal_username,
        sourceInvestor.portalusername,
        sourceInvestor.investorid
      ].filter(Boolean).map(s => String(s).trim().toLowerCase()));

      if (!grouped[sourceId]) {
        let sourceBalance = 0;
        const sourceAccs = accounts.filter(a => sourceIdSet.has(String(a.investor_id || a.id || '').trim().toLowerCase()));
        sourceAccs.forEach(acc => {
          const srcHist = (historyTable || []).filter(h => 
            sourceIdSet.has(String(h.investor_id || h.investorid || '').trim().toLowerCase()) && 
            num(h.year) === displayCommYear && 
            num(h.month_number) <= displayCommMonthIdx
          ).sort((a, b) => num(b.month_number) - num(a.month_number))[0];

          if (srcHist && num(srcHist.opening_balance) > 0) {
            sourceBalance += (num(srcHist.opening_balance) + num(srcHist.deposits || 0) - num(srcHist.withdrawals || 0));
          } else if (srcHist && num(srcHist.ending_balance) > 0) {
            sourceBalance += num(srcHist.ending_balance);
          } else {
            sourceBalance += num(acc.starting_capital || acc.capital || acc.Amount, 0);
          }
        });

        grouped[sourceId] = {
          sourceName: name,
          sourceBalance: sourceBalance,
          eligibleCapital: sourceBalance,
          percent: share.commission_percent,
          monthAmount: 0,
          yearAmount: 0
        };
      }
    });
  }

  // Include manual commission deposits in the breakdown (only through completed/finalized periods)
  let manualMonthAmt = new Decimal(0);
  let manualYearAmt = new Decimal(0);
  Object.keys(commDepByMonth).forEach(mNum => {
    const m = Number(mNum);
    const monthCommState = monthCommissionStateByMonth.get(m);
    if (m >= 1 && m <= lastCompletedMonth && !unfinalizedCompletedMonths.includes(m) && (!monthCommState || monthCommState.isBookable)) {
      const amt = roundMoney(commDepByMonth[mNum]);
      manualYearAmt = manualYearAmt.add(amt);
      commissionsEarnedYear = commissionsEarnedYear.add(amt);
      if (!isCrossYearJanuaryDisplay && m === displayCommMonthIdx) {
        manualMonthAmt = manualMonthAmt.add(amt);
        commissionsEarnedMonth = commissionsEarnedMonth.add(amt);
      }
    }
  });

  // Note: Unposted October candidate calculation is strictly decoupled from buildInvestorDashboard
  // and isolated in test/audit helpers (tests/helpers/unposted-october-audit.mjs) to guarantee it never contaminates the investor API.

  if (manualYearAmt.gt(0)) {
    grouped["manual_deposit"] = {
      sourceName: "Commission Added (Manual)",
      percent: "-",
      monthAmount: manualMonthAmt.toNumber(),
      yearAmount: manualYearAmt.toNumber()
    };
  }

  const commissionBreakdown = [];
  for (const sourceId in grouped) {
    commissionBreakdown.push(grouped[sourceId]);
  }
  commissionBreakdown.sort((a, b) => b.yearAmount - a.yearAmount);

  // Commission recipient detection: check if this investor has commission accounts, earnings, shares, or rules
  const hasAnyCommissionTies = Boolean(
    activeAccounts.some(a => bool(a.is_commission || a.is_commission === "true")) ||
    (commissionEarningsTable && commissionEarningsTable.some(r => {
      const recId = String(r.recipient_id || r.recipientid || r.recipient_investor_id || '').trim().toLowerCase();
      return investorIdSet.has(recId);
    })) ||
    (commissionSharesTable && commissionSharesTable.some(s => {
      const recId = String(s.recipient_investor_id || s.recipient_id || s.recipientid || '').trim().toLowerCase();
      return investorIdSet.has(recId);
    })) ||
    (commissionRulesTable && commissionRulesTable.some(r => {
      const recId = String(r.recipient_investor_id || r.recipient_id || r.recipientid || '').trim().toLowerCase();
      return investorIdSet.has(recId);
    })) ||
    Object.keys(commDepByMonth).length > 0
  );

  // Fail-closed verified-commission gate (no caller-supplied certification bypass):
  // Verified YTD remains unavailable whenever completed months are unfinalized,
  // or any month has premature commissions or unresolved superseded records.
  // Once finalized & locked with active replacement ledger rows, live production reports VERIFIED.
  const hasUnresolvedSupersededOutsideLoop = (commissionEarningsTable || []).some(r => {
    if (String(r.status || '').trim().toUpperCase() !== 'SUPERSEDED') return false;
    const recId = String(r.recipient_id || r.recipientid || r.recipient_investor_id || '').trim().toLowerCase();
    if (!(recId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(recId)))) return false;
    if (num(r.year) !== targetYear) return false;
    const mNum = num(r.month_number);
    const monthCommState = monthCommissionStateByMonth.get(mNum);
    const retRow = returnRowByMonth.get(mNum);
    const histRow = historyRecords.find(hr => hr.month_number === mNum);
    const isFinalizedLocked = monthCommState
      ? monthCommState.isMonthFinalizedLocked
      : Boolean(retRow && bool(retRow.locked) && (!histRow || bool(histRow.locked)));
    const hasActiveReplacement = (commissionEarningsTable || []).some(a => {
      const aRec = String(a.recipient_id || a.recipientid || a.recipient_investor_id || '').trim().toLowerCase();
      const aSt = String(a.status || '').trim().toUpperCase();
      return (aRec === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(aRec))) &&
        num(a.year) === targetYear &&
        num(a.month_number) === mNum &&
        aSt !== 'SUPERSEDED' && aSt !== 'VOID';
    });
    return !isFinalizedLocked || !hasActiveReplacement;
  });

  const isPriorDecPendingClose = Boolean(
    isCrossYearJanuaryDisplay && hasAnyCommissionTies && priorDecReturnRow && !isPriorDecFinalizedLocked
  );
  if (breakdown.length > 0 && breakdown[0].monthNumber === 1 && targetYear > CONFIG.defaultFundYear) {
    if (priorDecReturnRow && !isPriorDecFinalizedLocked && hasAnyCommissionTies) {
      breakdown[0].priorYearCapitalizedCommission = {
        year: priorDecYear,
        month: "December",
        amount: 0,
        isUnverified: true
      };
    } else if (priorYearDecCommAmount.gt(0)) {
      breakdown[0].priorYearCapitalizedCommission = {
        year: priorDecYear,
        month: "December",
        amount: priorYearDecCommAmount.toNumber(),
        isUnverified: false
      };
    }
  }

  const hasUnverifiedStateInLoop = Array.from(monthCommissionStateByMonth.values()).some(
    (s) => s.isMonthCommissionUnavailable || s.hasUnfinalizedSuperseded
  );
  const hasUnverifiedCommissions = hasAnyCommissionTies && (
    unfinalizedCompletedMonths.length > 0 ||
    unverifiedCommissionMonths.size > 0 ||
    hasUnverifiedStateInLoop ||
    hasUnresolvedSupersededOutsideLoop ||
    isPriorDecPendingClose
  );

  const BOOKED_COMMISSION_BASIS_LABEL = null;

  const extractRowYear = (r) => {
    const eff = String(r?.effective_accounting_date || r?.effective_date || r?.date || r?.request_date || "").trim();
    if (/^\d{4}/.test(eff)) return Number(eff.slice(0, 4));
    const y = num(r?.effectiveyear ?? r?.year ?? r?.Year, NaN);
    return Number.isInteger(y) && y >= 2020 && y <= 2100 ? y : NaN;
  };
  const detectedYears = new Set([CONFIG.defaultFundYear, currentYearIdx, targetYear]);
  [
    ...(returnsSheet || []),
    ...myDeposits,
    ...myWithdrawals,
    ...(historyTable || []).filter(h => {
      const rId = String(h.investor_id || h.investorid || "").trim().toLowerCase();
      return rId === internalId.toLowerCase() || (investorIdSet && investorIdSet.has(rId));
    })
  ].forEach(r => {
    const y = extractRowYear(r);
    if (Number.isInteger(y) && y >= CONFIG.defaultFundYear && y <= currentYearIdx + 2) {
      detectedYears.add(y);
    }
  });
  const minAvailYear = (startDate && startDate.getUTCFullYear() > CONFIG.defaultFundYear)
    ? Math.min(startDate.getUTCFullYear(), currentYearIdx)
    : CONFIG.defaultFundYear;
  const maxAvailYear = Math.min(currentYearIdx + 2, Math.max(minAvailYear, ...detectedYears));
  const availableYears = [];
  for (let y = minAvailYear; y <= maxAvailYear; y++) {
    availableYears.push(y);
  }

  return {
    selectedYear: targetYear,
    currentAccountingYear: currentYearIdx,
    availableYears,
    investor: { 
      investorId: id, 
      name: displayName, 
      splitPct, 
      recurringMonthlyDraw: recurringDraw,
      startDate: startDateStr,
      showFundPerformance: bool(investor.show_fund_performance ?? investor.showfundperformance),
      beneficiaries: parseStoredBeneficiaries(investor.beneficiaries),
      hasCommissionAccount: activeAccounts.some(a => bool(a.is_commission || a.is_commission === "true"))
    },
    summary: {
      startingCapital: startCapital,
      currentBalance: summaryBalance.toNumber(),
      totalGain: totalGain.toNumber(),
      totalTradingGainYtd: totalGain.toNumber(),
      totalGainUnavailable: isYtdUnfinalized,
      totalGainStatusText: isYtdUnfinalized ? FAIL_CLOSED_TEXT : null,
      totalGainVerificationStatus: ytdVerificationStatus,
      totalGainIsProvisional: isYtdUnfinalized ? false : hasProvisionalYtdMonths,
      totalGainScopeLabel: isYtdUnfinalized ? null : ytdPerformanceScopeLabel,
      totalGainDiagnosticNote: isYtdUnfinalized ? null : ytdProvisionalNote,
      ytdSettledThroughMonth: isYtdUnfinalized ? null : lastSettledPerfMonthName,
      ytdPendingCloseMonths: pendingPerfMonthNames,
      ytdUnlockedIncludedMonths: unlockedReturnPerfMonthNames,
      totalWithdrawals: lifetimeWithdrawalsResult.total,
      total_withdrawals: lifetimeWithdrawalsResult.total,
      totalWithdrawalsCount: lifetimeWithdrawalsResult.count,
      ytdWithdrawals: totalWithdrawals.toNumber(),
      totalCashIn: effectiveCashIn,
      externalDepositsYtd: effectiveCashIn,
      // totalExternalCashSent: lifetime confirmed external cash (NEW_CASH + HISTORICAL_PROVENANCE)
      // This is authoritative Total Deposits shown on the investor dashboard.
      totalExternalCashSent: totalExternalCashResult.total,
      externalDepositsLifetime: totalExternalCashResult.total,
      contributedBasis,
      lifetimeContributedBasis: contributedBasis,
      // totalPerformancePct / totalPerformanceDollar are null when no confirmed external cash exists.
      // Callers must display 'Not Established' — never fabricate 0%.
      totalPerformancePct,
      totalPerformanceDollar,
      cumulativeTradingReturnTwrPct: isYtdUnfinalized ? null : cumulativeTwr.cumulativeTradingReturnTwrPct,
      cumulativeTradingGainDollar: cumulativeTwr.cumulativeTradingGainDollar,
      cumulativeTwrStartMonth: cumulativeTwr.startMonth,
      cumulativeTwrEndMonth: cumulativeTwr.endMonth,
      cumulativeTwrScopeLabel: cumulativeTwr.scopeLabel,
      cumulativeTwrSettledMonthsCount: cumulativeTwr.settledMonthsCount,
      isProven: lifetimePerf.isProven,
      provenanceStatus: lifetimePerf.provenanceStatus,
      provenanceCompletenessStatus,
      provenanceCertifiedAt,
      provenanceCertifiedBy,
      provenanceCertificationNotes,
      hasConfirmedExternalCash: totalExternalCashResult.hasConfirmedRecords,
      netTradingReturnYtd: investorYtdPct,
      netTradingReturnLifetime: investorYtdPct,
      netChange: hasStartedByAsOf ? summaryBalance.sub(startCapital).toNumber() : 0,
      bookedCommissionsEarnedMonth: commissionsEarnedMonth.toNumber(),
      bookedCommissionsEarnedYear: commissionsEarnedYear.toNumber(),
      fundBookedCommissionsEarnedMonth: fundBookedCommissionsEarnedMonth.toNumber(),
      fundBookedCommissionsEarnedYear: fundBookedCommissionsEarnedYear.toNumber(),
      bookedCommissionsBasisLabel: BOOKED_COMMISSION_BASIS_LABEL,
      bookedCommissionsAttributionLabel: null,
      verifiedCommissionsEarnedMonth: hasUnverifiedCommissions ? null : commissionsEarnedMonth.toNumber(),
      verifiedCommissionsEarnedYear: hasUnverifiedCommissions ? null : commissionsEarnedYear.toNumber(),
      commissionsEarnedMonth: hasUnverifiedCommissions ? null : commissionsEarnedMonth.toNumber(),
      commissionsEarnedYear: hasUnverifiedCommissions ? null : commissionsEarnedYear.toNumber(),
      commissionsEarnedYearVerifiedLocked: commissionsEarnedYear.toNumber(),
      commissionsUnavailable: hasUnverifiedCommissions,
      commissionsEarnedMonthUnavailable: hasUnverifiedCommissions,
      commissionsEarnedYearUnavailable: hasUnverifiedCommissions,
      commissionsVerificationStatus: hasUnverifiedCommissions ? "UNVERIFIED" : "VERIFIED",
      commissionsStatusText: hasUnverifiedCommissions ? FAIL_CLOSED_TEXT : null,
      commMonthName: displayCommMonthName,
      commissionsEarnedMonthName: displayCommMonthName,
      commissionsEarnedMonthYear: displayCommMonthIdx > 0 ? displayCommYear : null,
      commissionsCapitalizedMonthName: capitalizedCommMonthName,
      commissionsCapitalizedMonthYear: capitalizedCommMonthIdx > 0 ? capitalizedCommYear : null,
      commissionsYtdCompletedMonthsCount: lastCompletedMonth,
      commissionsActivityMonthName: commActivityMonthName
    },
    dataSourceAuthority: (useSupabase && isAuthoritative) ? "AUTHORITATIVE_PRODUCTION_DB" : "NONAUTHORITATIVE_FALLBACK",
    source: `${useSupabase ? "Supabase" : "Sheets"} | ${safeLive.source || "System Default"}`,
    live: safeLive,
    liveDollarGains,
    fundPerformance,
    accountPerformance,
    monthlyHistory: monthlyHistory.map((r) => {
      const m = r.monthNumber;
      const isStarted = !startDate || (targetYear > startDate.getUTCFullYear()) || 
                       (targetYear === startDate.getUTCFullYear() && m >= (startDate.getUTCMonth() + 1));
      return {
        month: r.month,
        monthNumber: r.monthNumber,
        grossReturnPct: isStarted ? r.grossReturnPct : 0
      };
    }),
    commissionBreakdown,
    breakdown
  };
}
