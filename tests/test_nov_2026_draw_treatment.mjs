import assert from "node:assert/strict";
import { resolvePeriodDrawFulfillmentWithdrawal } from "../lib/accounting-engine.js";
import { calculateAccountingPeriod } from "../lib/accounting-period-engine.js";
import { executePeriodFinalizationWorkflow } from "../api/admin/accounting/finalize/index.js";

function makeBaseInputs({ withdrawals, year = 2026, month = 11 } = {}) {
  return {
    year,
    month,
    investors: [
      {
        id: "inv_65b7fbd9",
        portal_username: "jbennion",
        name: "J Bennion",
        status: "Active",
        starting_capital: 2785504.26,
        split_pct: 100,
        monthly_draw: 21500,
        created_at: "2026-01-01T00:00:00Z"
      },
      {
        id: "inv_other",
        portal_username: "otherinv",
        name: "Other Investor",
        status: "Active",
        starting_capital: 100000,
        split_pct: 100,
        monthly_draw: 1000,
        created_at: "2026-01-01T00:00:00Z"
      }
    ],
    accounts: [],
    deposits: [],
    withdrawals,
    commissionShares: [],
    monthlyHistory: [
      { investor_id: "inv_65b7fbd9", year: 2026, month_number: 10, opening_balance: 2700000, ending_balance: 2785504.26, locked: true },
      { investor_id: "inv_other", year: 2026, month_number: 10, opening_balance: 100000, ending_balance: 100000, locked: true }
    ],
    commissionEarnings: [],
    monthlyReturns: [
      { year: 2026, month_number: 10, month: "October", gross_return_pct: 3.05, locked: true, source: "MYFXBOOK_COMPLETED_MONTH" },
      { year: 2026, month_number: 11, month: "November", gross_return_pct: 3.18, locked: false, source: "Myfxbook (Auto Sync)" },
      { year: 2026, month_number: 12, month: "December", gross_return_pct: 0, locked: false, source: "Myfxbook (Auto Sync)" }
    ],
    cutoverAdjustments: []
  };
}

async function run() {
  console.log("Running November 2026 scoped draw-treatment offline tests...");

  const targetWithdrawal = {
    id: "d4a96d53-329e-476b-80c9-cb6bfde8ad57",
    investor_id: "inv_65b7fbd9",
    amount: 21500,
    status: "Completed",
    effective_accounting_date: "2026-11-01",
    year: 2026,
    month_number: 11,
    is_draw: false
  };

  // 1. Exact November 2026 match deducts $21,500 once, preserves is_draw=false, and updates inputHash + manifest
  {
    const otherRegularWd = {
      id: "other_wd_1",
      investor_id: "inv_other",
      amount: 1000,
      status: "Completed",
      effective_accounting_date: "2026-11-01",
      year: 2026,
      month_number: 11,
      is_draw: false
    };
    const inputs = makeBaseInputs({ withdrawals: [targetWithdrawal, otherRegularWd] });
    const res = calculateAccountingPeriod(inputs);

    // Source object must not be mutated
    assert.strictEqual(targetWithdrawal.is_draw, false, "Stored is_draw flag must remain preserved (false)");

    const jb = res.investors.find((i) => i.investorId === "inv_65b7fbd9");
    assert.strictEqual(jb.withdrawals, 21500);
    assert.strictEqual(jb.drawFulfillmentWithdrawals, 21500);
    assert.strictEqual(jb.effectiveDrawToDeduct, 0, "jbennion must not be deducted a second $21,500 draw");
    assert.strictEqual(res.drawTreatments.length, 1);
    assert.strictEqual(res.drawTreatments[0].transactionId, "d4a96d53-329e-476b-80c9-cb6bfde8ad57");
    assert.strictEqual(res.drawTreatments[0].preservedStoredIsDraw, false);

    // Other investor with matching monthly_draw=1000 and is_draw=false is unchanged (deducts remainingDraw=1000)
    const other = res.investors.find((i) => i.investorId === "inv_other");
    assert.strictEqual(other.withdrawals, 1000);
    assert.strictEqual(other.drawFulfillmentWithdrawals, 0);
    assert.strictEqual(other.effectiveDrawToDeduct, 1000);

    // inputHash must differ when drawTreatments is present vs standard is_draw=true (explicitTreatment=null)
    const standardFlagRes = calculateAccountingPeriod(
      makeBaseInputs({ withdrawals: [{ ...targetWithdrawal, is_draw: true }, otherRegularWd] })
    );
    assert.notStrictEqual(res.inputHash, standardFlagRes.inputHash, "Explicit draw treatment must be included in canonical inputHash");

    // Finalize dry-run workflow uses identical calculation inputs and exposes drawTreatments in manifest
    const mockDb = {
      from() {
        const chain = {
          select() { return chain; },
          eq() { return chain; },
          then(resolve, reject) { return Promise.resolve({ data: [], error: null }).then(resolve, reject); }
        };
        return chain;
      }
    };
    const dryOutcome = await executePeriodFinalizationWorkflow({
      db: mockDb,
      accountingDataLoader: async () => inputs,
      yr: 2026,
      m: 11,
      dryRun: true,
      finalizationEnabled: false,
      allowOpenReturn: true,
      asOfDate: "2026-12-01T15:00:00Z"
    });
    assert.strictEqual(dryOutcome.statusCode, 200);
    assert.strictEqual(dryOutcome.payload.manifest.inputHash, res.inputHash);
    assert.strictEqual(dryOutcome.payload.manifest.drawTreatments.length, 1);
    console.log("  PASS [1]: Exact Nov 2026 withdrawal deducts once, preserves is_draw=false, leaves others unchanged, and anchors inputHash");
  }

  // 2. Fail-closed checks: wrong period, wrong amount, wrong investor, wrong date, or different tx ID
  {
    assert.strictEqual(resolvePeriodDrawFulfillmentWithdrawal(targetWithdrawal, { year: 2026, month: 12 }).isDrawFulfillment, false);
    assert.strictEqual(resolvePeriodDrawFulfillmentWithdrawal(targetWithdrawal, { year: 2026, month: 10 }).isDrawFulfillment, false);
    assert.strictEqual(resolvePeriodDrawFulfillmentWithdrawal({ ...targetWithdrawal, amount: 21501 }, { year: 2026, month: 11 }).isDrawFulfillment, false);
    assert.strictEqual(resolvePeriodDrawFulfillmentWithdrawal({ ...targetWithdrawal, investor_id: "inv_other" }, { year: 2026, month: 11 }).isDrawFulfillment, false);
    assert.strictEqual(resolvePeriodDrawFulfillmentWithdrawal({ ...targetWithdrawal, effective_accounting_date: "2026-11-02" }, { year: 2026, month: 11 }).isDrawFulfillment, false);
    assert.strictEqual(resolvePeriodDrawFulfillmentWithdrawal({ ...targetWithdrawal, id: "different-tx-id" }, { year: 2026, month: 11 }).isDrawFulfillment, false);
    console.log("  PASS [2]: Scoped treatment fails closed on period, txId, investor, amount, or date mismatch");
  }

  console.log("ALL NOVEMBER 2026 DRAW TREATMENT TESTS PASSED (2/2 suites).");
}

run().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
