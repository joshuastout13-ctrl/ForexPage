import assert from "node:assert/strict";
import {
  extractMyfxbookMonthlyAnalysisMetric,
  fetchMyfxbookMonthlyAnalysisReturn
} from "../lib/myfxbook.js";
import cronMonthEndCloseHandler from "../api/cron/month-end-close.js";

function makeReqRes({ method = "POST", query = {}, body = {}, headers = {} } = {}) {
  const req = { method, query, body, headers };
  const res = {
    statusCode: 200,
    payload: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.payload = data;
      return this;
    }
  };
  return { req, res };
}

function buildMonthlyAnalysisHtml({
  activeYear = 2026,
  changeChecked = true,
  title = "Monthly Gain(Change)",
  ariaLabels = ['Oct 2026, 3.05.', 'Nov 2026, 3.18.'],
  overviewMonthPct = "0.00%"
} = {}) {
  const checkedAttr = changeChecked ? "checked" : "";
  const rects = ariaLabels
    .map((label, idx) => `<rect x="${idx * 20}" y="10" width="12" height="40" aria-label="${label}"></rect>`)
    .join("");
  return `
    <html>
      <body>
        <table><tr><td>This Month</td><td><span>${overviewMonthPct}</span></td></tr></table>
        <div id="monthlyAnalyticsContainerDiv">
          <div id="monthlyChartPortlet">
            <ul id="monthlyChartTabs" class="nav nav-tabs ready">
              <li class="dropdown pull-right tabdrop active"><a class="dropdown-toggle" data-toggle="dropdown" href="#"><i class="fa fa-angle-down"></i></a>
                <ul class="dropdown-menu">
                  <li class="bold disabled"><a class="disabled">Monthly Analytics</a></li>
                  <li class="${activeYear === 2025 ? "active" : ""}"><a href="#" value="2025" name="yearTab">2025</a></li>
                  <li class="${activeYear === 2026 ? "active" : ""}"><a href="#" value="2026" name="yearTab">2026</a></li>
                </ul>
              </li>
            </ul>
            <input type="radio" id="showChangeCheck" name="monthlyMetric" ${checkedAttr} />
            <div id="monthlyCont">
              <svg><text>${title}</text><g>${rects}</g></svg>
            </div>
          </div>
        </div>
      </body>
    </html>
  `;
}

function makeMinimalCronDb({ monthlyReturnRow, onUpdate = null } = {}) {
  const mkChain = (table) => {
    const state = { filters: {}, isUpdate: false, updatePayload: null };
    const exec = async () => {
      if (state.isUpdate) {
        if (onUpdate) onUpdate(table, state.updatePayload, state.filters);
        return { data: [], error: null };
      }
      if (table === "accounting_periods") return { data: [], error: null };
      if (table === "monthly_returns") {
        return { data: monthlyReturnRow ? [monthlyReturnRow] : [], error: null };
      }
      return { data: [], error: null };
    };
    const chain = {
      select() { return chain; },
      eq(col, val) { state.filters[col] = val; return chain; },
      update(payload) { state.isUpdate = true; state.updatePayload = payload; return chain; },
      then(resolve, reject) { return exec().then(resolve, reject); }
    };
    return chain;
  };
  return {
    from(table) { return mkChain(table); }
  };
}

function makeMinimalAccountingLoader(grossReturnPct = 3.18) {
  return async () => ({
    investors: [
      { id: "inv_1", name: "Investor One", status: "Active", starting_capital: 100000, cash_in: 100000, split_pct: 100, created_at: "2026-01-01T00:00:00Z" }
    ],
    deposits: [],
    withdrawals: [],
    monthlyReturns: [
      { year: 2026, month_number: 10, month: "October", gross_return_pct: 3.05, locked: true, source: "MYFXBOOK_COMPLETED_MONTH" },
      { year: 2026, month_number: 11, month: "November", gross_return_pct: grossReturnPct, locked: false, source: "Myfxbook (Auto Sync)" }
    ],
    monthlyHistory: [
      { investor_id: "inv_1", year: 2026, month_number: 10, opening_balance: 100000, ending_balance: 103050, return_pct: 3.05, locked: true },
      { investor_id: "inv_1", year: 2026, month_number: 11, opening_balance: 103050, ending_balance: 103050, return_pct: 0, locked: false }
    ],
    commissionShares: [],
    commissionEarnings: []
  });
}

async function run() {
  console.log("Running November Close Monthly Analysis offline tests...");

  // 1. Pure parser tests
  {
    const html = buildMonthlyAnalysisHtml({
      activeYear: 2026,
      ariaLabels: ["Oct 2026, 3.05.", "Nov 2026, 3.18."],
      overviewMonthPct: "0.00%"
    });
    const nov = extractMyfxbookMonthlyAnalysisMetric(html, { year: 2026, month: 11 });
    assert.strictEqual(nov.available, true);
    assert.strictEqual(nov.grossReturnPct, 3.18);
    assert.strictEqual(nov.source, "MYFXBOOK_MONTHLY_ANALYSIS");

    // Missing Dec 2026 bar must NEVER fall back to overview 0.00%
    const decMissing = extractMyfxbookMonthlyAnalysisMetric(html, { year: 2026, month: 12 });
    assert.strictEqual(decMissing.available, false);
    assert.strictEqual(decMissing.reason, "MONTHLY_ANALYSIS_MONTH_NOT_FOUND");
    assert.strictEqual(decMissing.grossReturnPct, null);

    // Genuine 0% bar in Monthly Analysis must be preserved as 0 with available=true
    const htmlZeroDec = buildMonthlyAnalysisHtml({
      activeYear: 2026,
      ariaLabels: ["Nov 2026, 3.18.", "Dec 2026, 0."],
      overviewMonthPct: "0.00%"
    });
    const decZero = extractMyfxbookMonthlyAnalysisMetric(htmlZeroDec, { year: 2026, month: 12 });
    assert.strictEqual(decZero.available, true);
    assert.strictEqual(decZero.grossReturnPct, 0);

    // Wrong active year tab must fail closed
    const htmlWrongYear = buildMonthlyAnalysisHtml({
      activeYear: 2025,
      ariaLabels: ["Nov 2026, 3.18."]
    });
    const wrongYear = extractMyfxbookMonthlyAnalysisMetric(htmlWrongYear, { year: 2026, month: 11 });
    assert.strictEqual(wrongYear.available, false);
    assert.strictEqual(wrongYear.reason, "MONTHLY_ANALYSIS_YEAR_MISMATCH");
    assert.strictEqual(wrongYear.grossReturnPct, null);

    // Wrong metric mode must fail closed
    const htmlWrongMode = buildMonthlyAnalysisHtml({
      activeYear: 2026,
      changeChecked: false,
      title: "Monthly Profit",
      ariaLabels: ["Nov 2026, 3.18."]
    });
    const wrongMode = extractMyfxbookMonthlyAnalysisMetric(htmlWrongMode, { year: 2026, month: 11 });
    assert.strictEqual(wrongMode.available, false);
    assert.strictEqual(wrongMode.reason, "MONTHLY_ANALYSIS_WRONG_METRIC_MODE");
    assert.strictEqual(wrongMode.grossReturnPct, null);

    console.log("  PASS [1]: extractMyfxbookMonthlyAnalysisMetric parses exact month/year and distinguishes missing vs genuine 0%");
  }

  // 2. Fetcher retry & missing-token fail-closed tests
  {
    const noToken = await fetchMyfxbookMonthlyAnalysisReturn({ year: 2026, month: 11, token: "" });
    assert.strictEqual(noToken.available, false);
    assert.strictEqual(noToken.reason, "SCRAPER_TOKEN_MISSING");
    assert.strictEqual(noToken.grossReturnPct, null);

    let attempts = 0;
    let capturedUrl = "";
    const retried = await fetchMyfxbookMonthlyAnalysisReturn({
      year: 2026,
      month: 11,
      token: "test_scrape_token",
      targetUrl: "https://www.myfxbook.com/members/test/11915183",
      retryDelayMs: 0,
      fetchFn: async (url) => {
        attempts += 1;
        capturedUrl = url;
        if (attempts === 1) return { ok: false, status: 502, text: async () => "Bad Gateway" };
        return {
          ok: true,
          status: 200,
          text: async () => buildMonthlyAnalysisHtml({ activeYear: 2026, ariaLabels: ["Nov 2026, 3.18."] })
        };
      }
    });
    assert.strictEqual(attempts, 2);
    assert.ok(capturedUrl.includes("playWithBrowser="), "Scrape.do request must include playWithBrowser");
    assert.ok(capturedUrl.includes("monthlyAnalyticsContainerDiv"), "playWithBrowser must scroll #monthlyAnalyticsContainerDiv");
    assert.strictEqual(retried.available, true);
    assert.strictEqual(retried.grossReturnPct, 3.18);
    assert.ok(retried.capturedAt, "capturedAt timestamp should be populated");

    console.log("  PASS [2]: fetchMyfxbookMonthlyAnalysisReturn fails closed without token and retries transient 502 once");
  }

  // 3. month-end-close.js Monthly Analysis enforcement tests
  const prevCronSecret = process.env.CRON_SECRET;
  const prevAutoClose = process.env.AUTO_MONTH_END_CLOSE_ENABLED;
  const prevFinalize = process.env.ACCOUNTING_FINALIZATION_ENABLED;
  const prevFreeze = process.env.ACCOUNTING_RETURN_FREEZE_ENABLED;

  try {
    process.env.CRON_SECRET = "test_nov_close_secret";
    process.env.AUTO_MONTH_END_CLOSE_ENABLED = "false";
    process.env.ACCOUNTING_FINALIZATION_ENABLED = "false";
    process.env.ACCOUNTING_RETURN_FREEZE_ENABLED = "false";

    // 3a. Unavailable Monthly Analysis -> 422 MONTHLY_ANALYSIS_UNAVAILABLE, zero DB writes
    let updates = 0;
    const db = makeMinimalCronDb({
      monthlyReturnRow: { year: 2026, month_number: 11, gross_return_pct: 3.18, source: "Myfxbook (Auto Sync)", locked: false },
      onUpdate: () => { updates += 1; }
    });
    {
      const { req, res } = makeReqRes({ headers: { authorization: "Bearer test_nov_close_secret" } });
      await cronMonthEndCloseHandler(req, res, {
        supabase: db,
        asOfDate: "2026-12-01T15:00:00Z",
        loadAccountingData: makeMinimalAccountingLoader(3.18),
        dispatchAdministratorAlert: async () => {},
        fetchMonthlyAnalysisReturn: async () => ({
          available: false,
          reason: "MONTHLY_ANALYSIS_MONTH_NOT_FOUND",
          grossReturnPct: null
        })
      });
      assert.strictEqual(res.statusCode, 422);
      assert.strictEqual(res.payload.error, "MONTHLY_ANALYSIS_UNAVAILABLE");
      assert.strictEqual(updates, 0);
    }

    // 3b. Conflict between stored 3.18% and Monthly Analysis 2.50% -> 409 MONTHLY_RETURN_SOURCE_CONFLICT, zero DB writes
    {
      const { req, res } = makeReqRes({ headers: { authorization: "Bearer test_nov_close_secret" } });
      await cronMonthEndCloseHandler(req, res, {
        supabase: db,
        asOfDate: "2026-12-01T15:00:00Z",
        loadAccountingData: makeMinimalAccountingLoader(3.18),
        dispatchAdministratorAlert: async () => {},
        fetchMonthlyAnalysisReturn: async () => ({
          available: true,
          targetYear: 2026,
          targetMonth: 11,
          grossReturnPct: 2.50,
          capturedAt: "2026-12-01T15:00:00Z"
        })
      });
      assert.strictEqual(res.statusCode, 409);
      assert.strictEqual(res.payload.error, "MONTHLY_RETURN_SOURCE_CONFLICT");
      assert.strictEqual(res.payload.storedGrossReturnPct, 3.18);
      assert.strictEqual(res.payload.monthlyAnalysisGrossReturnPct, 2.5);
      assert.strictEqual(updates, 0);
    }

    // 3c. Stale Monthly Analysis captured before Nov settlement in America/Los_Angeles -> 422 MONTHLY_ANALYSIS_STALE
    {
      const { req, res } = makeReqRes({ headers: { authorization: "Bearer test_nov_close_secret" } });
      await cronMonthEndCloseHandler(req, res, {
        supabase: db,
        asOfDate: "2026-12-01T15:00:00Z",
        loadAccountingData: makeMinimalAccountingLoader(3.18),
        dispatchAdministratorAlert: async () => {},
        fetchMonthlyAnalysisReturn: async () => ({
          available: true,
          targetYear: 2026,
          targetMonth: 11,
          grossReturnPct: 3.18,
          capturedAt: "2026-11-30T23:30:00Z" // 3:30 PM PT Nov 30 (before month end)
        })
      });
      assert.strictEqual(res.statusCode, 422);
      assert.strictEqual(res.payload.error, "MONTHLY_ANALYSIS_STALE");
      assert.strictEqual(updates, 0);
    }

    // 3d. Matching Monthly Analysis 3.18% captured after settlement -> 200 SHADOW_PREVIEW_ONLY with verification details
    {
      const { req, res } = makeReqRes({ headers: { authorization: "Bearer test_nov_close_secret" } });
      await cronMonthEndCloseHandler(req, res, {
        supabase: db,
        asOfDate: "2026-12-01T15:00:00Z",
        loadAccountingData: makeMinimalAccountingLoader(3.18),
        dispatchAdministratorAlert: async () => {},
        fetchMonthlyAnalysisReturn: async () => ({
          available: true,
          targetYear: 2026,
          targetMonth: 11,
          grossReturnPct: 3.18,
          rawLabel: "Nov 2026, 3.18",
          source: "MYFXBOOK_MONTHLY_ANALYSIS",
          capturedAt: "2026-12-01T14:55:00Z"
        })
      });
      assert.strictEqual(res.statusCode, 200, JSON.stringify(res.payload));
      assert.strictEqual(res.payload.mode, "SHADOW_PREVIEW_ONLY");
      assert.strictEqual(res.payload.monthlyAnalysisVerification?.checked, true);
      assert.strictEqual(res.payload.monthlyAnalysisVerification?.grossReturnPct, 3.18);
      assert.strictEqual(updates, 0);
    }

    // 3e. Genuine 0% Monthly Analysis matching stored 0% -> 200 SHADOW_PREVIEW_ONLY (not treated as missing)
    {
      const dbZero = makeMinimalCronDb({
        monthlyReturnRow: { year: 2026, month_number: 11, gross_return_pct: 0, source: "Myfxbook (Auto Sync)", locked: false },
        onUpdate: () => { updates += 1; }
      });
      const { req, res } = makeReqRes({ headers: { authorization: "Bearer test_nov_close_secret" } });
      await cronMonthEndCloseHandler(req, res, {
        supabase: dbZero,
        asOfDate: "2026-12-01T15:00:00Z",
        loadAccountingData: makeMinimalAccountingLoader(0),
        dispatchAdministratorAlert: async () => {},
        fetchMonthlyAnalysisReturn: async () => ({
          available: true,
          targetYear: 2026,
          targetMonth: 11,
          grossReturnPct: 0,
          rawLabel: "Nov 2026, 0",
          source: "MYFXBOOK_MONTHLY_ANALYSIS",
          capturedAt: "2026-12-01T14:55:00Z"
        })
      });
      assert.strictEqual(res.statusCode, 200, JSON.stringify(res.payload));
      assert.strictEqual(res.payload.mode, "SHADOW_PREVIEW_ONLY");
      assert.strictEqual(res.payload.monthlyAnalysisVerification?.grossReturnPct, 0);
    }

    console.log("  PASS [3]: month-end-close enforces Monthly Analysis verification, conflict/stale fail-closed, and genuine 0%");
    console.log("ALL NOVEMBER CLOSE MONTHLY ANALYSIS TESTS PASSED (3/3 suites).");
  } finally {
    process.env.CRON_SECRET = prevCronSecret;
    process.env.AUTO_MONTH_END_CLOSE_ENABLED = prevAutoClose;
    process.env.ACCOUNTING_FINALIZATION_ENABLED = prevFinalize;
    process.env.ACCOUNTING_RETURN_FREEZE_ENABLED = prevFreeze;
  }
}

run().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
