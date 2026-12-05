import assert from "node:assert/strict";
import { calculateLifetimePerformance } from "../lib/accounting-engine.js";
import { buildInvestorDashboard } from "../lib/dashboard.js";

async function run() {
  console.log("Running Total Performance Option A offline tests...");

  // 1. Unit tests for calculateLifetimePerformance
  {
    // Owner's exact example: $100k deposit + $100k trading gain + $25k referral commissions = $225k balance -> 100%, not 125%
    const ownerExample = calculateLifetimePerformance({
      totalExternalCashSent: 100000,
      hasConfirmedExternalCashRecords: true,
      currentBalance: 225000,
      lifetimeSettledWithdrawals: 0,
      lifetimeCommissionsCredited: 25000,
      provenanceCompletenessStatus: "COMPLETE"
    });
    assert.strictEqual(ownerExample.totalPerformanceDollar, 100000);
    assert.strictEqual(ownerExample.totalPerformancePct, 100);

    // Withdrawal addback: $100k deposit, $50k trading gain, $30k withdrawal -> $120k balance -> $50k / 50%
    const withWithdrawal = calculateLifetimePerformance({
      totalExternalCashSent: 100000,
      hasConfirmedExternalCashRecords: true,
      currentBalance: 120000,
      lifetimeSettledWithdrawals: 30000,
      lifetimeCommissionsCredited: 0,
      provenanceCompletenessStatus: "COMPLETE"
    });
    assert.strictEqual(withWithdrawal.totalPerformanceDollar, 50000);
    assert.strictEqual(withWithdrawal.totalPerformancePct, 50);

    // Combined: $100k deposit + $100k gain + $25k commissions - $30k withdrawal = $195k balance -> $100k / 100%
    const combined = calculateLifetimePerformance({
      totalExternalCashSent: 100000,
      hasConfirmedExternalCashRecords: true,
      currentBalance: 195000,
      lifetimeSettledWithdrawals: 30000,
      lifetimeCommissionsCredited: 25000,
      provenanceCompletenessStatus: "COMPLETE"
    });
    assert.strictEqual(combined.totalPerformanceDollar, 100000);
    assert.strictEqual(combined.totalPerformancePct, 100);

    // Fail-closed on PARTIAL provenance
    const partial = calculateLifetimePerformance({
      totalExternalCashSent: 100000,
      hasConfirmedExternalCashRecords: true,
      currentBalance: 195000,
      lifetimeSettledWithdrawals: 30000,
      lifetimeCommissionsCredited: 25000,
      provenanceCompletenessStatus: "PARTIAL"
    });
    assert.strictEqual(partial.totalPerformanceDollar, null);
    assert.strictEqual(partial.totalPerformancePct, null);

    console.log("  PASS [1]: calculateLifetimePerformance Option A unit cases & fail-closed guard");
  }

  // 2. End-to-end getDashboardData test (ledger balances untouched, performance strips commissions & adds back withdrawals)
  {
    const preloadedData = {
      asOfDate: "2026-03-15T12:00:00Z",
      rawInvestors: [
        {
          id: "inv_opt_a",
          portal_username: "opta_user",
          first_name: "Option",
          last_name: "A",
          split_pct: 100,
          start_date: "2026-01-01",
          status: "Active"
        }
      ],
      accounts: [
        {
          id: "acc_opt_a",
          investor_id: "inv_opt_a",
          starting_capital: 100000,
          status: "Active",
          external_cash_provenance_status: "COMPLETE"
        }
      ],
      depositsSheet: [
        {
          id: "dep_1",
          investor_id: "inv_opt_a",
          account_id: "acc_opt_a",
          amount: 100000,
          accounting_treatment: "HISTORICAL_PROVENANCE",
          status: "confirmed",
          date: "2026-01-01"
        }
      ],
      withdrawalsSheet: [
        {
          id: "wd_1",
          investor_id: "inv_opt_a",
          account_id: "acc_opt_a",
          amount: 20000,
          status: "Completed",
          effective_accounting_date: "2026-02-01",
          year: 2026,
          month_number: 2
        }
      ],
      returnsSheet: [
        { year: 2026, month_number: 1, month: "January", gross_return_pct: 10, locked: true },
        { year: 2026, month_number: 2, month: "February", gross_return_pct: 10, locked: true },
        { year: 2026, month_number: 3, month: "March", gross_return_pct: 0, locked: false }
      ],
      historyTable: [
        { investor_id: "inv_opt_a", year: 2026, month_number: 1, opening_balance: 100000, deposits: 0, withdrawals: 0, ending_balance: 110000, locked: true },
        // Feb opening includes $5,000 Jan commission (110k + 5k = 115k), minus $20k withdrawal = 95k eligible, + 10% = $104,500 ending
        { investor_id: "inv_opt_a", year: 2026, month_number: 2, opening_balance: 115000, deposits: 0, withdrawals: 20000, ending_balance: 104500, locked: true },
        // Mar opening = Feb ending $104,500 + Feb $0 commission = $104,500
        { investor_id: "inv_opt_a", year: 2026, month_number: 3, opening_balance: 104500, deposits: 0, withdrawals: 0, ending_balance: 104500, locked: false }
      ],
      commissionEarningsTable: [
        {
          id: "ce_1",
          recipient_investor_id: "inv_opt_a",
          source_investor_id: "inv_src",
          year: 2026,
          month_number: 1,
          amount: 5000,
          status: "ACTIVE",
          created_at: "2026-02-01T10:00:00Z"
        }
      ],
      commissionSharesTable: [],
      commissionRulesTable: [],
      cutoverTable: [],
      live: { today: "0.00%", week: "0.00%", month: "0.00%", year: "21.00%", source: "Offline" }
    };

    const dash = await buildInvestorDashboard("opta_user", preloadedData, { asOfDate: "2026-03-15T12:00:00Z" });
    // Current balance must remain 100% untouched ($104,500)
    assert.strictEqual(dash.summary.currentBalance, 104500);
    assert.strictEqual(dash.summary.totalExternalCashSent, 100000);
    assert.strictEqual(dash.summary.totalWithdrawals, 20000);
    assert.strictEqual(dash.summary.lifetimeCommissionsCredited, 5000);
    // Trading gains: Jan $10,000 + Feb $9,500 = $19,500 (104,500 + 20,000 - 100,000 - 5,000 = 19,500) -> 19.5%
    assert.strictEqual(dash.summary.totalPerformanceDollar, 19500);
    assert.strictEqual(dash.summary.totalPerformancePct, 19.5);
    console.log("  PASS [2]: getDashboardData preserves currentBalance and computes Option A Total Performance ($19,500 / 19.50%)");
  }

  console.log("ALL TOTAL PERFORMANCE OPTION A TESTS PASSED (2/2 suites).");
}

run().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
