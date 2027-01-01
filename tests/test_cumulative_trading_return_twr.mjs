import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Strict offline isolation before importing any repository module.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.SUPABASE_ANON_KEY;
delete process.env.DATA_SOURCE;
process.env.SESSION_SECRET = "test_cumulative_twr_offline_secret";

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

const { calculateCumulativeTimeWeightedReturn } = await import("../lib/accounting-engine.js");
const { buildInvestorDashboard } = await import("../lib/dashboard.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function makeBasePreload({
  asOfDate = "2026-04-15T12:00:00Z",
  startDate = "2026-01-01",
  startCapital = 100000,
  splitPct = 100,
  returnsSheet = null,
  depositsSheet = [],
  withdrawalsSheet = [],
  historyTable = [],
  commissionEarningsTable = []
} = {}) {
  const defaultReturns = [
    { year: 2026, month_number: 1, month: "January", gross_return_pct: 5.0, locked: true },
    { year: 2026, month_number: 2, month: "February", gross_return_pct: 4.0, locked: true },
    { year: 2026, month_number: 3, month: "March", gross_return_pct: 0.0, locked: true },
    { year: 2026, month_number: 4, month: "April", gross_return_pct: 0.0, locked: false }
  ];
  return {
    asOfDate,
    rawInvestors: [
      {
        id: "inv_twr",
        first_name: "TWR",
        last_name: "Tester",
        email: "twr@example.test",
        portal_username: "twruser",
        active: true,
        split_pct: splitPct,
        monthly_draw: 0,
        start_date: startDate,
        role: "Investor",
        show_fund_performance: false
      }
    ],
    accounts: [
      {
        id: "twruser",
        investor_id: "inv_twr",
        account_name: "twruser",
        starting_capital: startCapital,
        startingcapital: startCapital,
        total_cash_in: startCapital,
        open_date: startDate,
        external_cash_provenance_status: "COMPLETE",
        status: "Active"
      }
    ],
    returnsSheet: returnsSheet || defaultReturns,
    depositsSheet,
    withdrawalsSheet,
    historyTable,
    commissionEarningsTable,
    commissionSharesTable: [],
    commissionRulesTable: [],
    cutoverTable: [],
    live: { today: "0.00%", week: "0.00%", month: "0.00%", year: "9.20%", source: "Offline" }
  };
}

async function run() {
  console.log("=== CUMULATIVE TRADING RETURN (TWR) OFFLINE TEST SUITE ===");

  // Baseline: Jan +5% ($5,000), Feb +4% ($4,200), Mar 0% ($0) => TWR = 1.05 * 1.04 - 1 = 9.20%, Gain = $9,200
  const baseHist = [
    { investor_id: "inv_twr", year: 2026, month_number: 1, opening_balance: 100000, deposits: 0, withdrawals: 0, ending_balance: 105000, gross_return_pct: 5, locked: true },
    { investor_id: "inv_twr", year: 2026, month_number: 2, opening_balance: 105000, deposits: 0, withdrawals: 0, ending_balance: 109200, gross_return_pct: 4, locked: true },
    { investor_id: "inv_twr", year: 2026, month_number: 3, opening_balance: 109200, deposits: 0, withdrawals: 0, ending_balance: 109200, gross_return_pct: 0, locked: true },
    { investor_id: "inv_twr", year: 2026, month_number: 4, opening_balance: 109200, deposits: 0, withdrawals: 0, ending_balance: 109200, gross_return_pct: 0, locked: false }
  ];
  const baseDash = await buildInvestorDashboard("inv_twr", makeBasePreload({ historyTable: baseHist }));
  assert.strictEqual(baseDash.summary.cumulativeTradingReturnTwrPct, 9.2);
  assert.strictEqual(baseDash.summary.cumulativeTradingGainDollar, 9200);
  assert.strictEqual(baseDash.summary.cumulativeTwrStartMonth, "2026-01");
  assert.strictEqual(baseDash.summary.cumulativeTwrEndMonth, "2026-03");
  assert.strictEqual(baseDash.summary.cumulativeTwrScopeLabel, "Since Jan 2026");

  // 1. Deposit invariance (+$100,000 in 0% March; wire created_at in Feb, effective_accounting_date in Mar)
  {
    const depHist = [
      baseHist[0],
      baseHist[1],
      { investor_id: "inv_twr", year: 2026, month_number: 3, opening_balance: 109200, deposits: 100000, withdrawals: 0, ending_balance: 209200, gross_return_pct: 0, locked: true },
      { investor_id: "inv_twr", year: 2026, month_number: 4, opening_balance: 209200, deposits: 0, withdrawals: 0, ending_balance: 209200, gross_return_pct: 0, locked: false }
    ];
    const depDash = await buildInvestorDashboard("inv_twr", makeBasePreload({
      historyTable: depHist,
      depositsSheet: [
        {
          id: "dep_mar",
          investor_id: "inv_twr",
          account_id: "twruser",
          amount: 100000,
          date: "2026-02-26",
          created_at: "2026-02-26T15:00:00Z",
          effective_accounting_date: "2026-03-01",
          status: "confirmed",
          accounting_treatment: "NEW_CASH"
        }
      ]
    }));
    assert.strictEqual(depDash.summary.cumulativeTradingReturnTwrPct, 9.2, "Deposit must NOT change TWR %");
    assert.strictEqual(depDash.summary.cumulativeTradingGainDollar, 9200, "Deposit must NOT change Trading Gain $");
    assert.strictEqual(depDash.summary.currentBalance, 209200);
    const febRow = depDash.breakdown.find((r) => r.monthNumber === 2);
    const marRow = depDash.breakdown.find((r) => r.monthNumber === 3);
    assert.strictEqual(febRow.deposits, 0, "Wire received Feb 26 with effective_accounting_date Mar 1 must NOT appear in Feb");
    assert.strictEqual(marRow.deposits, 100000, "Wire with effective_accounting_date Mar 1 must appear in Mar");
  }

  // 2. Withdrawal invariance (-$50,000 in 0% March)
  {
    const wdHist = [
      baseHist[0],
      baseHist[1],
      { investor_id: "inv_twr", year: 2026, month_number: 3, opening_balance: 109200, deposits: 0, withdrawals: 50000, ending_balance: 59200, gross_return_pct: 0, locked: true },
      { investor_id: "inv_twr", year: 2026, month_number: 4, opening_balance: 59200, deposits: 0, withdrawals: 0, ending_balance: 59200, gross_return_pct: 0, locked: false }
    ];
    const wdDash = await buildInvestorDashboard("inv_twr", makeBasePreload({
      historyTable: wdHist,
      withdrawalsSheet: [
        {
          id: "wd_mar",
          investor_id: "inv_twr",
          account_id: "twruser",
          amount: 50000,
          request_date: "2026-03-01",
          effective_accounting_date: "2026-03-01",
          year: 2026,
          month_number: 3,
          status: "Completed"
        }
      ]
    }));
    assert.strictEqual(wdDash.summary.cumulativeTradingReturnTwrPct, 9.2, "Withdrawal must NOT change TWR %");
    assert.strictEqual(wdDash.summary.cumulativeTradingGainDollar, 9200, "Withdrawal must NOT change Trading Gain $");
    assert.strictEqual(wdDash.summary.currentBalance, 59200);
  }

  // 3. Referral commission invariance (+$25,000 commission earned in Feb, capitalized into Mar opening at 0% return)
  {
    const commHist = [
      baseHist[0],
      baseHist[1],
      { investor_id: "inv_twr", year: 2026, month_number: 3, opening_balance: 134200, deposits: 0, withdrawals: 0, ending_balance: 134200, gross_return_pct: 0, locked: true },
      { investor_id: "inv_twr", year: 2026, month_number: 4, opening_balance: 134200, deposits: 0, withdrawals: 0, ending_balance: 134200, gross_return_pct: 0, locked: false }
    ];
    const commDash = await buildInvestorDashboard("inv_twr", makeBasePreload({
      historyTable: commHist,
      commissionEarningsTable: [
        {
          id: "ce_feb",
          recipient_id: "inv_twr",
          source_investor_id: "other_src",
          year: 2026,
          month_number: 2,
          amount: 25000,
          status: "ACTIVE"
        }
      ]
    }));
    assert.strictEqual(commDash.summary.cumulativeTradingReturnTwrPct, 9.2, "Referral commission must NOT change TWR %");
    assert.strictEqual(commDash.summary.cumulativeTradingGainDollar, 9200, "Referral commission must NOT inflate Trading Gain $");
    assert.strictEqual(commDash.summary.currentBalance, 134200, "Ending balance must include capitalized commission");
  }

  // 4. $0-balance pre-funded month exclusion (stoneandco-style Jan $0 balance -> TWR starts Feb)
  {
    const zeroJanHist = [
      { investor_id: "inv_twr", year: 2026, month_number: 1, opening_balance: 0, deposits: 0, withdrawals: 0, ending_balance: 0, gross_return_pct: 5, locked: true },
      { investor_id: "inv_twr", year: 2026, month_number: 2, opening_balance: 25000, deposits: 0, withdrawals: 0, ending_balance: 26000, gross_return_pct: 4, locked: true },
      { investor_id: "inv_twr", year: 2026, month_number: 3, opening_balance: 26000, deposits: 0, withdrawals: 0, ending_balance: 26000, gross_return_pct: 0, locked: true },
      { investor_id: "inv_twr", year: 2026, month_number: 4, opening_balance: 26000, deposits: 0, withdrawals: 0, ending_balance: 26000, gross_return_pct: 0, locked: false }
    ];
    const zeroJanDash = await buildInvestorDashboard("inv_twr", makeBasePreload({
      startCapital: 0,
      historyTable: zeroJanHist,
      commissionEarningsTable: [
        { id: "ce_jan", recipient_id: "inv_twr", source_investor_id: "other_src", year: 2026, month_number: 1, amount: 25000, status: "ACTIVE" }
      ]
    }));
    assert.strictEqual(zeroJanDash.summary.cumulativeTradingReturnTwrPct, 4, "Pre-funded $0 Jan must be excluded from TWR");
    assert.strictEqual(zeroJanDash.summary.cumulativeTradingGainDollar, 1000);
    assert.strictEqual(zeroJanDash.summary.cumulativeTwrStartMonth, "2026-02");
    assert.strictEqual(zeroJanDash.summary.cumulativeTwrScopeLabel, "Since Feb 2026");

    // Direct pure helper check: negative pre-reset balance & $0 net deployed (opening === withdrawal) are excluded
    const nonPositiveExcluded = calculateCumulativeTimeWeightedReturn({
      settledMonthlyPeriods: [
        { year: 2026, monthNumber: 7, openingBalance: -3084.3, adjustedStartingBalance: -3084.3, effectiveReturnPct: 2.08, tradingGain: -64.29, isSettled: true },
        { year: 2026, monthNumber: 10, openingBalance: 1702.78, adjustedStartingBalance: 0, effectiveReturnPct: 2.03, tradingGain: 0, isSettled: true },
        { year: 2026, monthNumber: 11, openingBalance: 1770.13, adjustedStartingBalance: 70.13, effectiveReturnPct: 2.12, tradingGain: 1.49, isSettled: true }
      ]
    });
    assert.strictEqual(nonPositiveExcluded.startMonth, "2026-11");
    assert.strictEqual(nonPositiveExcluded.scopeLabel, "Since Nov 2026");
    assert.strictEqual(nonPositiveExcluded.cumulativeTradingReturnTwrPct, 2.12);
    assert.strictEqual(nonPositiveExcluded.cumulativeTradingGainDollar, 1.49);
    assert.strictEqual(nonPositiveExcluded.settledMonthsCount, 1);
  }

  // 5. Multi-year compounding (2026 + 2027) & year-tab invariance
  {
    const multiReturns = [
      { year: 2026, month_number: 11, month: "November", gross_return_pct: 10.0, locked: true },
      { year: 2026, month_number: 12, month: "December", gross_return_pct: 0.0, locked: true },
      { year: 2027, month_number: 1, month: "January", gross_return_pct: 5.0, locked: true },
      { year: 2027, month_number: 2, month: "February", gross_return_pct: 0.0, locked: false }
    ];
    const multiHist = [
      { investor_id: "inv_twr", year: 2026, month_number: 11, opening_balance: 100000, deposits: 0, withdrawals: 0, ending_balance: 110000, gross_return_pct: 10, locked: true },
      { investor_id: "inv_twr", year: 2026, month_number: 12, opening_balance: 110000, deposits: 0, withdrawals: 0, ending_balance: 110000, gross_return_pct: 0, locked: true },
      { investor_id: "inv_twr", year: 2027, month_number: 1, opening_balance: 110000, deposits: 0, withdrawals: 0, ending_balance: 115500, gross_return_pct: 5, locked: true },
      { investor_id: "inv_twr", year: 2027, month_number: 2, opening_balance: 115500, deposits: 0, withdrawals: 0, ending_balance: 115500, gross_return_pct: 0, locked: false }
    ];
    const multiPreload = makeBasePreload({
      asOfDate: "2027-02-15T12:00:00Z",
      startDate: "2026-11-01",
      returnsSheet: multiReturns,
      historyTable: multiHist
    });
    const d2026 = await buildInvestorDashboard("inv_twr", multiPreload, { year: 2026 });
    const d2027 = await buildInvestorDashboard("inv_twr", multiPreload, { year: 2027 });
    // 1.10 * 1.05 - 1 = 15.50%, total trading gain = $10,000 + $5,500 = $15,500
    assert.strictEqual(d2026.summary.cumulativeTradingReturnTwrPct, 15.5);
    assert.strictEqual(d2027.summary.cumulativeTradingReturnTwrPct, 15.5);
    assert.strictEqual(d2026.summary.cumulativeTradingGainDollar, 15500);
    assert.strictEqual(d2027.summary.cumulativeTradingGainDollar, 15500);
    assert.strictEqual(d2026.summary.cumulativeTwrScopeLabel, "Since Nov 2026");
    assert.strictEqual(d2027.summary.cumulativeTwrScopeLabel, "Since Nov 2026");
  }

  // 6. Brand-new account (0 settled months) fails closed cleanly
  {
    const newDash = await buildInvestorDashboard("inv_twr", makeBasePreload({
      asOfDate: "2026-12-15T12:00:00Z",
      startDate: "2026-12-01",
      startCapital: 5000,
      returnsSheet: [{ year: 2026, month_number: 12, month: "December", gross_return_pct: 0, locked: false }],
      historyTable: [{ investor_id: "inv_twr", year: 2026, month_number: 12, opening_balance: 5000, deposits: 0, withdrawals: 0, ending_balance: 5000, gross_return_pct: 0, locked: false }]
    }));
    assert.strictEqual(newDash.summary.cumulativeTradingReturnTwrPct, null);
    assert.strictEqual(newDash.summary.cumulativeTwrScopeLabel, null);
    assert.strictEqual(newDash.summary.cumulativeTradingGainDollar, 0);

    // Direct pure helper check on empty array
    const emptyCalc = calculateCumulativeTimeWeightedReturn({ settledMonthlyPeriods: [] });
    assert.strictEqual(emptyCalc.cumulativeTradingReturnTwrPct, null);
    assert.strictEqual(emptyCalc.settledMonthsCount, 0);
  }

  // 7. Static contract check on index.html
  {
    const html = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");
    assert.ok(html.includes('label: "Cumulative Trading Return (TWR)"'), "index.html must label card 'Cumulative Trading Return (TWR)'");
    assert.ok(html.includes('label: "Total Trading Gain"'), "index.html must label card 'Total Trading Gain'");
    assert.ok(html.includes("summary.cumulativeTradingReturnTwrPct"), "index.html must render cumulativeTradingReturnTwrPct");
    assert.ok(!html.includes("perfSubvalue = money(summary.totalPerformanceDollar)"), "TWR card must not mix dollar gain into percentage card");
  }

  assert.strictEqual(networkCalls.length, 0, `Unexpected network calls: ${JSON.stringify(networkCalls)}`);
  console.log("ALL CUMULATIVE TRADING RETURN (TWR) OFFLINE TESTS PASSED (7/7 suites, 0 network calls)");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
