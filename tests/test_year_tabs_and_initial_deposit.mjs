import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import moduleApi from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Strict offline isolation before importing any repository module.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.SUPABASE_ANON_KEY;
delete process.env.DATA_SOURCE;
process.env.SESSION_SECRET = "test_year_tabs_and_initial_deposit_secret";

const networkCalls = [];
function blockNetwork(apiName) {
  return function blockedNetworkCall(...args) {
    networkCalls.push({ apiName, arg0: String(args[0] || "") });
    throw new Error(`Offline test violation: unexpected ${apiName} network attempt`);
  };
}

globalThis.fetch = blockNetwork("fetch");
http.request = blockNetwork("http.request");
http.get = blockNetwork("http.get");
https.request = blockNetwork("https.request");
https.get = blockNetwork("https.get");
net.connect = blockNetwork("net.connect");
net.createConnection = blockNetwork("net.createConnection");

const { createSession } = await import("../lib/auth.js");
const { buildInvestorDashboard } = await import("../lib/dashboard.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

async function loadInvestorsIndexRouteOffline(harness) {
  const routeFileUrl = pathToFileURL(path.join(repoRoot, "api/admin/investors/index.js")).href;
  const supabaseFileUrl = pathToFileURL(path.join(repoRoot, "lib/supabase.js")).href;
  globalThis.__YEAR_TABS_TEST_HARNESS__ = harness;
  const supabaseShimUrl = `${supabaseFileUrl}?year_tabs_shim=1`;
  const supabaseShimSource = `
    export let supabase = new Proxy({}, {
      get(_t, prop) {
        const client = globalThis.__YEAR_TABS_TEST_HARNESS__.getClient();
        if (!client) return undefined;
        const val = client[prop];
        return typeof val === "function" ? val.bind(client) : val;
      }
    });
    export async function readSupabaseTable(table, builder) {
      return [];
    }
  `;

  let hook = null;
  if (typeof moduleApi.registerHooks === "function") {
    hook = moduleApi.registerHooks({
      resolve(specifier, context, nextResolve) {
        const parent = context.parentURL || "";
        if (parent.startsWith(routeFileUrl) && specifier.endsWith("lib/supabase.js")) {
          return { url: supabaseShimUrl, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === supabaseShimUrl) {
          return { format: "module", shortCircuit: true, source: supabaseShimSource };
        }
        return nextLoad(url, context);
      }
    });
  } else if (typeof moduleApi.register === "function") {
    const loaderSource = `
      export async function resolve(specifier, context, nextResolve) {
        const parent = context.parentURL || "";
        if (parent.startsWith(${JSON.stringify(routeFileUrl)}) && specifier.endsWith("lib/supabase.js")) {
          return { url: ${JSON.stringify(supabaseShimUrl)}, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === ${JSON.stringify(supabaseShimUrl)}) {
          return { format: "module", shortCircuit: true, source: ${JSON.stringify(supabaseShimSource)} };
        }
        return nextLoad(url, context);
      }
    `;
    moduleApi.register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);
  }

  try {
    const mod = await import(`${routeFileUrl}?v=year_tabs_${Date.now()}`);
    return mod.default;
  } finally {
    if (hook && typeof hook.deregister === "function") hook.deregister();
  }
}

function makeAdminPostReqRes(body = {}) {
  const token = createSession({ adminId: "admin_year_tabs_test", role: "admin" });
  const req = {
    method: "POST",
    body,
    headers: { cookie: `scff_admin_session=${encodeURIComponent(token)}` }
  };
  let statusCode = 200;
  let jsonPayload = null;
  const res = {
    status(c) { statusCode = c; return res; },
    json(d) { jsonPayload = d; return res; },
    getStatus: () => statusCode,
    getJson: () => jsonPayload
  };
  return { req, res };
}

function makeDmehringerPreloadedData({ asOfDate = "2026-12-10T12:00:00Z", jan2027ReturnPct = 0, settled2027 = false } = {}) {
  const monthNames = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"
  ];
  const returns2027 = monthNames.map((name, idx) => ({
    month_number: idx + 1,
    year: 2027,
    month: name,
    gross_return_pct: idx === 0 ? jan2027ReturnPct : 0,
    locked: Boolean(settled2027 && idx === 0)
  }));

  return {
    asOfDate,
    rawInvestors: [
      {
        id: "inv_0d6ebf30",
        first_name: "Dawn",
        last_name: "Mehringer",
        email: "dawn@example.test",
        portal_username: "dmehringer",
        active: true,
        split_pct: 70,
        monthly_draw: 0,
        start_date: "2026-12-01",
        role: "Investor",
        show_fund_performance: false
      }
    ],
    accounts: [
      {
        id: "dmehringer",
        investor_id: "inv_0d6ebf30",
        account_name: "dmehringer",
        starting_capital: 5000,
        startingcapital: 5000,
        total_cash_in: 5000,
        open_date: "2026-12-01",
        external_cash_provenance_status: "UNKNOWN",
        status: "Active"
      }
    ],
    returnsSheet: [
      { month_number: 11, year: 2026, month: "November", gross_return_pct: 3.18, locked: settled2027 },
      { month_number: 12, year: 2026, month: "December", gross_return_pct: 0, locked: settled2027 },
      ...returns2027
    ],
    depositsSheet: [
      {
        id: "dep_init_dmehringer_20261201",
        investor_id: "inv_0d6ebf30",
        account_id: "dmehringer",
        amount: 5000,
        date: "2026-12-01",
        effective_accounting_date: "2026-12-01",
        type: "Initial Deposit",
        status: "confirmed",
        accounting_treatment: "HISTORICAL_PROVENANCE"
      },
      {
        id: "dep_jan_2027",
        investor_id: "inv_0d6ebf30",
        account_id: "dmehringer",
        amount: 100000,
        date: "2027-01-01",
        effective_accounting_date: "2027-01-01",
        type: "Deposit",
        status: "confirmed",
        accounting_treatment: "NEW_CASH"
      }
    ],
    withdrawalsSheet: [],
    commissionRulesTable: [],
    commissionSharesTable: [],
    commissionEarningsTable: [],
    historyTable: [
      {
        investor_id: "inv_0d6ebf30",
        year: 2026,
        month_number: 11,
        opening_balance: 0,
        deposits: 0,
        withdrawals: 0,
        ending_balance: 0,
        gross_return_pct: 0,
        locked: true
      },
      {
        investor_id: "inv_0d6ebf30",
        year: 2026,
        month_number: 12,
        opening_balance: 5000,
        deposits: 0,
        withdrawals: 0,
        ending_balance: 5000,
        gross_return_pct: 0,
        locked: settled2027
      }
    ],
    cutoverTable: [],
    live: { today: "0.00%", week: "0.00%", month: "0.00%", year: "3.18%", source: "Offline" }
  };
}

async function run() {
  console.log("=== YEAR TABS & INITIAL DEPOSIT OFFLINE TEST SUITE ===");

  // 1. dmehringer in Dec 2026 (default 2026 view)
  {
    const preloaded = makeDmehringerPreloadedData({ asOfDate: "2026-12-10T12:00:00Z" });
    const dash2026 = await buildInvestorDashboard("inv_0d6ebf30", preloaded);
    assert.strictEqual(dash2026.selectedYear, 2026);
    assert.strictEqual(dash2026.currentAccountingYear, 2026);
    assert.deepStrictEqual(dash2026.availableYears, [2026, 2027]);
    assert.strictEqual(dash2026.summary.totalExternalCashSent, 105000, "Initial $5k + Jan 2027 $100k = $105k");
    assert.strictEqual(dash2026.summary.currentBalance, 5000, "2026 currentBalance stays $5k (no double-count, no early 2027 deposit)");

    const dec2026Row = dash2026.breakdown.find((r) => r.monthNumber === 12);
    assert.ok(dec2026Row, "Dec 2026 breakdown row must exist");
    assert.strictEqual(dec2026Row.startingBalance, 5000);
    assert.strictEqual(dec2026Row.endingBalance, 5000);
  }

  // 2. dmehringer clicking 2027 tab while still in Dec 2026 (+ synthesized empty year 2028)
  {
    const preloaded = makeDmehringerPreloadedData({ asOfDate: "2026-12-10T12:00:00Z" });
    const dash2027 = await buildInvestorDashboard("inv_0d6ebf30", preloaded, { year: 2027 });
    assert.strictEqual(dash2027.selectedYear, 2027);
    assert.strictEqual(dash2027.currentAccountingYear, 2026);
    assert.deepStrictEqual(dash2027.availableYears, [2026, 2027]);
    assert.strictEqual(dash2027.summary.totalExternalCashSent, 105000);
    assert.strictEqual(dash2027.summary.currentBalance, 5000, "Viewing 2027 in 2026 preserves live $5k currentBalance");
    assert.strictEqual(dash2027.monthlyHistory.length, 12, "2027 projection renders 12 calendar months");

    const jan2027Row = dash2027.breakdown.find((r) => r.monthNumber === 1);
    assert.ok(jan2027Row, "Jan 2027 breakdown row must exist");
    assert.strictEqual(jan2027Row.startingBalance, 5000);
    assert.strictEqual(jan2027Row.deposits, 100000);
    assert.strictEqual(jan2027Row.endingBalance, 105000);
    assert.strictEqual(jan2027Row.isProjection, true);

    const dash2028 = await buildInvestorDashboard("inv_0d6ebf30", preloaded, { year: 2028 });
    assert.strictEqual(dash2028.selectedYear, 2028);
    assert.strictEqual(dash2028.monthlyHistory.length, 12, "Missing year synthesizes 12 calendar months cleanly");
    assert.strictEqual(dash2028.summary.currentBalance, 5000);
  }

  // 3. Multi-year rollover in 2027: defaults to 2027, switching back to 2026 shows 2026 table without losing 2027 summary balance
  {
    const preloaded = makeDmehringerPreloadedData({ asOfDate: "2027-02-15T12:00:00Z", jan2027ReturnPct: 2.5, settled2027: true });
    const dashDefault = await buildInvestorDashboard("inv_0d6ebf30", preloaded);
    assert.strictEqual(dashDefault.selectedYear, 2027);
    assert.strictEqual(dashDefault.currentAccountingYear, 2027);
    assert.deepStrictEqual(dashDefault.availableYears, [2026, 2027]);
    assert.strictEqual(dashDefault.summary.currentBalance, 106837.5);

    const dashPast2026 = await buildInvestorDashboard("inv_0d6ebf30", preloaded, { year: 2026 });
    assert.strictEqual(dashPast2026.selectedYear, 2026);
    assert.strictEqual(dashPast2026.summary.currentBalance, 106837.5, "Viewing 2026 tab during 2027 retains current 2027 balance");
    assert.ok(dashPast2026.breakdown.some((r) => r.monthNumber === 12 && r.endingBalance === 5000));
  }

  // 4. POST /api/admin/investors records HISTORICAL_PROVENANCE initial deposit only when startingCapital > 0
  {
    const insertedRows = { investors: [], investor_accounts: [], deposits: [] };
    const harness = {
      getClient() {
        return {
          from(table) {
            return {
              insert(rows) {
                insertedRows[table].push(...rows);
                return {
                  select() {
                    return Promise.resolve({ data: rows, error: null });
                  }
                };
              }
            };
          }
        };
      }
    };
    const handler = await loadInvestorsIndexRouteOffline(harness);

    const { req: reqWithCap, res: resWithCap } = makeAdminPostReqRes({
      firstName: "Dawn",
      lastName: "Mehringer",
      portalUsername: "dmehringer_test",
      startingCapital: 5000,
      startDate: "2026-12-01",
      splitPct: 70
    });
    await handler(reqWithCap, resWithCap);
    assert.strictEqual(resWithCap.getStatus(), 200);
    const json1 = resWithCap.getJson();
    assert.ok(json1.initialDeposit, "initialDeposit returned when startingCapital > 0");
    assert.strictEqual(insertedRows.deposits.length, 1);
    assert.strictEqual(insertedRows.deposits[0].amount, 5000);
    assert.strictEqual(insertedRows.deposits[0].date, "2026-12-01");
    assert.strictEqual(insertedRows.deposits[0].effective_accounting_date, "2026-12-01");
    assert.strictEqual(insertedRows.deposits[0].status, "confirmed");
    assert.strictEqual(insertedRows.deposits[0].accounting_treatment, "HISTORICAL_PROVENANCE");
    assert.ok(insertedRows.deposits[0].idempotency_key.startsWith("initial_open_"));

    // Reset and test startingCapital = 0 -> no deposit inserted
    insertedRows.investors = [];
    insertedRows.investor_accounts = [];
    insertedRows.deposits = [];
    const { req: reqZero, res: resZero } = makeAdminPostReqRes({
      firstName: "Zero",
      lastName: "Investor",
      portalUsername: "zero_test",
      startingCapital: 0,
      startDate: "2026-12-01",
      splitPct: 70
    });
    await handler(reqZero, resZero);
    assert.strictEqual(resZero.getStatus(), 200);
    assert.strictEqual(resZero.getJson().initialDeposit, null);
    assert.strictEqual(insertedRows.deposits.length, 0);
  }

  // 5. Cross-year January 1 commission display (Dec 2026 locked vs unlocked)
  {
    const makeCommRolloverData = ({ asOfDate, decLocked, decEarnings = [] }) => ({
      asOfDate,
      rawInvestors: [
        {
          id: "rec_1",
          first_name: "Rec",
          last_name: "One",
          portal_username: "rec1",
          active: true,
          split_pct: 100,
          monthly_draw: 0,
          start_date: "2026-01-01",
          role: "Investor"
        },
        {
          id: "src_1",
          first_name: "Src",
          last_name: "Investor",
          portal_username: "src1",
          active: true,
          split_pct: 70,
          monthly_draw: 0,
          start_date: "2026-01-01",
          role: "Investor"
        }
      ],
      accounts: [
        { id: "acc_rec1", investor_id: "rec_1", starting_capital: 100000, open_date: "2026-01-01", status: "Active", is_commission: true },
        { id: "acc_src1", investor_id: "src_1", starting_capital: 200000, open_date: "2026-01-01", status: "Active", is_commission: false }
      ],
      returnsSheet: [
        { year: 2026, month_number: 11, month: "November", gross_return_pct: 3.18, locked: true },
        { year: 2026, month_number: 12, month: "December", gross_return_pct: 2.94, locked: decLocked },
        { year: 2027, month_number: 1, month: "January", gross_return_pct: 0, locked: false }
      ],
      depositsSheet: [],
      withdrawalsSheet: [],
      commissionRulesTable: [],
      commissionSharesTable: [
        { id: "cs_1", source_investor_id: "src_1", recipient_investor_id: "rec_1", commission_percent: 30, effective_start_date: "2026-01-01", status: "active" }
      ],
      commissionEarningsTable: [
        { id: "ce_nov", recipient_id: "rec_1", source_investor_id: "src_1", year: 2026, month_number: 11, amount: 1500, status: "ACTIVE", created_at: "2026-12-01T10:00:00Z" },
        ...decEarnings
      ],
      historyTable: [
        { investor_id: "rec_1", year: 2026, month_number: 11, opening_balance: 100000, ending_balance: 103180, gross_return_pct: 3.18, locked: true },
        { investor_id: "rec_1", year: 2026, month_number: 12, opening_balance: 104680, ending_balance: decLocked ? 107757.59 : 104680, gross_return_pct: decLocked ? 2.94 : 0, locked: decLocked },
        { investor_id: "src_1", year: 2026, month_number: 12, opening_balance: 200000, deposits: 0, withdrawals: 0, ending_balance: 204116, gross_return_pct: 2.94, locked: decLocked },
        ...(decLocked ? [{ investor_id: "rec_1", year: 2027, month_number: 1, opening_balance: 109521.59, ending_balance: 109521.59, gross_return_pct: 0, locked: false }] : [])
      ],
      cutoverTable: [],
      live: { today: "0.00%", week: "0.00%", month: "0.00%", year: "0.00%", source: "Offline" }
    });

    // 5a. Post-close Jan 1, 2027 (3:00 AM PT, Dec locked)
    const decRow = { id: "ce_dec", recipient_id: "rec_1", source_investor_id: "src_1", year: 2026, month_number: 12, amount: 1764, status: "ACTIVE", created_at: "2027-01-01T10:00:00Z" };
    const lockedData = makeCommRolloverData({ asOfDate: "2027-01-01T11:00:00Z", decLocked: true, decEarnings: [decRow] });

    const dash2027 = await buildInvestorDashboard("rec_1", lockedData);
    assert.strictEqual(dash2027.selectedYear, 2027);
    assert.strictEqual(dash2027.summary.commissionsActivityMonthName, "December");
    assert.strictEqual(dash2027.summary.commissionsEarnedMonthYear, 2026);
    assert.strictEqual(dash2027.summary.commissionsCapitalizedMonthName, "January");
    assert.strictEqual(dash2027.summary.commissionsCapitalizedMonthYear, 2027);
    assert.strictEqual(dash2027.summary.commissionsYtdCompletedMonthsCount, 0);
    assert.strictEqual(dash2027.summary.bookedCommissionsEarnedMonth, 1764);
    assert.strictEqual(dash2027.summary.bookedCommissionsEarnedYear, 0);
    assert.strictEqual(dash2027.summary.commissionsVerificationStatus, "VERIFIED");
    assert.strictEqual(dash2027.summary.commissionsUnavailable, false);
    assert.strictEqual(dash2027.commissionBreakdown.length, 1);
    assert.strictEqual(dash2027.commissionBreakdown[0].monthAmount, 1764);
    assert.strictEqual(dash2027.commissionBreakdown[0].yearAmount, 0);
    assert.strictEqual(dash2027.commissionBreakdown[0].percent, 30);
    assert.strictEqual(dash2027.commissionBreakdown[0].eligibleCapital, 200000);
    assert.deepStrictEqual(dash2027.breakdown[0].priorYearCapitalizedCommission, {
      year: 2026,
      month: "December",
      amount: 1764,
      isUnverified: false
    });

    const dash2026 = await buildInvestorDashboard("rec_1", lockedData, { year: 2026 });
    assert.strictEqual(dash2026.selectedYear, 2026);
    assert.strictEqual(dash2026.summary.commissionsYtdCompletedMonthsCount, 12);
    assert.strictEqual(dash2026.summary.bookedCommissionsEarnedMonth, 1764);
    assert.strictEqual(dash2026.summary.bookedCommissionsEarnedYear, 3264);

    // 5b. Pre-close Jan 1, 2027 (1:00 AM PT, Dec unlocked) -> fails closed
    const unlockedData = makeCommRolloverData({ asOfDate: "2027-01-01T09:00:00Z", decLocked: false, decEarnings: [] });
    const dashPreClose = await buildInvestorDashboard("rec_1", unlockedData);
    assert.strictEqual(dashPreClose.summary.commissionsUnavailable, true);
    assert.strictEqual(dashPreClose.summary.commissionsVerificationStatus, "UNVERIFIED");
    assert.deepStrictEqual(dashPreClose.breakdown[0].priorYearCapitalizedCommission, {
      year: 2026,
      month: "December",
      amount: 0,
      isUnverified: true
    });
  }

  // 6. Static contracts for api/me.js and index.html
  {
    const meSrc = fs.readFileSync(path.join(repoRoot, "api/me.js"), "utf8");
    assert.ok(meSrc.includes("Invalid year parameter"), "api/me.js must reject invalid year param");
    assert.ok(meSrc.includes("{ year: parsedYear }"), "api/me.js must pass { year: parsedYear } to buildInvestorDashboard");

    const htmlSrc = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
    assert.ok(htmlSrc.includes('id="yearTabsBar"'), "index.html must include #yearTabsBar container");
    assert.ok(htmlSrc.includes("function renderYearTabs"), "index.html must define renderYearTabs");
    assert.ok(htmlSrc.includes("function selectDashboardYear"), "index.html must define selectDashboardYear");
    assert.ok(htmlSrc.includes("/api/me?year="), "index.html must fetch /api/me?year= for selected tabs");
    assert.ok(!htmlSrc.includes("2026 Booked YTD"), "index.html must not hardcode 2026 Booked YTD");
    assert.ok(!htmlSrc.includes("Jan–${earnedMonthName} 2026 earned"), "index.html must not hardcode 2026 in ytdCommScope");
    assert.ok(htmlSrc.includes("priorYearCapitalizedCommission"), "index.html must render priorYearCapitalizedCommission on January row");
  }

  assert.strictEqual(networkCalls.length, 0, "Zero network calls allowed in offline test");
  console.log("ALL YEAR TABS & INITIAL DEPOSIT OFFLINE TESTS PASSED (0 network calls)");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
