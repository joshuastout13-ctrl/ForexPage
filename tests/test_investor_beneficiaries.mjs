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
process.env.SESSION_SECRET = "test_investor_beneficiaries_offline_secret";

const networkCalls = [];
const originalFetch = globalThis.fetch;
const originalHttpRequest = http.request;
const originalHttpGet = http.get;
const originalHttpsRequest = https.request;
const originalHttpsGet = https.get;
const originalNetConnect = net.connect;
const originalNetCreateConnection = net.createConnection;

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
const { MAX_BENEFICIARIES, normalizeBeneficiaries, parseStoredBeneficiaries } = await import("../lib/beneficiaries.js");
const { buildInvestorDashboard } = await import("../lib/dashboard.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

async function loadRealInvestorByIdRouteOffline(harness) {
  const routeFileUrl = pathToFileURL(path.join(repoRoot, "api/admin/investors/[id].js")).href;
  const supabaseFileUrl = pathToFileURL(path.join(repoRoot, "lib/supabase.js")).href;
  globalThis.__BENEFICIARIES_TEST_HARNESS__ = harness;
  const supabaseShimUrl = `${supabaseFileUrl}?beneficiaries_shim=1`;
  const supabaseShimSource = `
    export let supabase = new Proxy({}, {
      get(_t, prop) {
        const client = globalThis.__BENEFICIARIES_TEST_HARNESS__.getClient();
        if (!client) return undefined;
        const val = client[prop];
        return typeof val === "function" ? val.bind(client) : val;
      }
    });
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
    const mod = await import(`${routeFileUrl}?v=beneficiaries_${Date.now()}`);
    return mod.default;
  } finally {
    if (hook && typeof hook.deregister === "function") hook.deregister();
  }
}

function makeAdminReqRes({ method = "PATCH", id = "inv_ben", body = {} } = {}) {
  const token = createSession({ adminId: "admin_ben_test", role: "admin" });
  const req = {
    method,
    query: { id },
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

async function run() {
  console.log("=== INVESTOR BENEFICIARIES OFFLINE TEST SUITE ===");

  // 1. Helper validation & normalization tests
  {
    assert.deepStrictEqual(normalizeBeneficiaries(null), { ok: true, beneficiaries: [] });
    assert.deepStrictEqual(normalizeBeneficiaries(undefined), { ok: true, beneficiaries: [] });

    // Single row without percentage & skipping blank rows
    const single = normalizeBeneficiaries([
      { name: "  Jane Doe  ", relationship: " Spouse ", share_pct: "" },
      { name: "", relationship: "", share_pct: "" }
    ]);
    assert.deepStrictEqual(single, {
      ok: true,
      beneficiaries: [{ name: "Jane Doe", relationship: "Spouse", share_pct: null }]
    });

    // Multiple rows summing to 100%
    const multi = normalizeBeneficiaries([
      { name: "Child One", relationship: "Child", sharePct: 50 },
      { name: "Child Two", relation: "Child", percentage: "50" }
    ]);
    assert.deepStrictEqual(multi, {
      ok: true,
      beneficiaries: [
        { name: "Child One", relationship: "Child", share_pct: 50 },
        { name: "Child Two", relationship: "Child", share_pct: 50 }
      ]
    });

    // Reject missing name on non-blank row, invalid percentages, >100% total, >MAX_BENEFICIARIES, non-array
    assert.strictEqual(normalizeBeneficiaries("bad").ok, false);
    assert.strictEqual(normalizeBeneficiaries([{ name: "", relationship: "Spouse" }]).ok, false);
    assert.strictEqual(normalizeBeneficiaries([{ name: "Bad Pct", share_pct: 0 }]).ok, false);
    assert.strictEqual(normalizeBeneficiaries([{ name: "Over", share_pct: 100.5 }]).ok, false);
    assert.strictEqual(
      normalizeBeneficiaries([
        { name: "A", share_pct: 60 },
        { name: "B", share_pct: 41 }
      ]).ok,
      false
    );
    const tooMany = Array.from({ length: MAX_BENEFICIARIES + 1 }, (_, idx) => ({ name: `Ben ${idx}` }));
    assert.strictEqual(normalizeBeneficiaries(tooMany).ok, false);

    // parseStoredBeneficiaries handles JSON string, JSONB array, null, and malformed strings without throwing
    assert.deepStrictEqual(parseStoredBeneficiaries(null), []);
    assert.deepStrictEqual(parseStoredBeneficiaries("not-json"), []);
    assert.deepStrictEqual(
      parseStoredBeneficiaries(JSON.stringify([{ name: "Alice", relationship: "Trust", share_pct: 100 }, { name: "" }])),
      [{ name: "Alice", relationship: "Trust", share_pct: 100 }]
    );

    console.log("  PASS [1]: normalizeBeneficiaries & parseStoredBeneficiaries handle 0/1/multi rows and fail closed on invalid input");
  }

  // 2. PATCH/PUT /api/admin/investors/[id] integration (offline fake RPC client)
  {
    const rpcCalls = [];
    const activeClient = {
      async rpc(fn, params) {
        rpcCalls.push({ fn, params });
        return {
          data: {
            status: "SUCCESS",
            investor: { id: params.p_investor_id, ...params.p_investor_updates },
            accounts_updated: 0,
            account_created: false
          },
          error: null
        };
      },
      from() {
        throw new Error("PATCH/PUT must not call supabase.from()");
      }
    };
    const handler = await loadRealInvestorByIdRouteOffline({ getClient: () => activeClient });

    // Invalid beneficiaries fails with 400 BEFORE RPC
    {
      const { req, res } = makeAdminReqRes({
        method: "PATCH",
        id: "inv_ben",
        body: { beneficiaries: [{ name: "A", share_pct: 70 }, { name: "B", share_pct: 40 }] }
      });
      await handler(req, res);
      assert.strictEqual(res.getStatus(), 400);
      assert.strictEqual(res.getJson().code, "INVALID_BENEFICIARIES");
      assert.strictEqual(rpcCalls.length, 0);
    }

    // 1 beneficiary
    {
      const { req, res } = makeAdminReqRes({
        method: "PATCH",
        id: "inv_ben",
        body: { beneficiaries: [{ name: "Jane Doe", relationship: "Spouse", share_pct: 100 }] }
      });
      await handler(req, res);
      assert.strictEqual(res.getStatus(), 200);
      assert.deepStrictEqual(rpcCalls.at(-1).params.p_investor_updates.beneficiaries, [
        { name: "Jane Doe", relationship: "Spouse", share_pct: 100 }
      ]);
    }

    // Multiple beneficiaries
    {
      const { req, res } = makeAdminReqRes({
        method: "PUT",
        id: "inv_ben",
        body: {
          beneficiaries: [
            { name: "Ben One", relationship: "Child", share_pct: 50 },
            { name: "Ben Two", relationship: "Child", share_pct: 50 }
          ]
        }
      });
      await handler(req, res);
      assert.strictEqual(res.getStatus(), 200);
      assert.strictEqual(rpcCalls.at(-1).params.p_investor_updates.beneficiaries.length, 2);
    }

    // Empty array clears beneficiaries
    {
      const { req, res } = makeAdminReqRes({
        method: "PATCH",
        id: "inv_ben",
        body: { beneficiaries: [] }
      });
      await handler(req, res);
      assert.strictEqual(res.getStatus(), 200);
      assert.deepStrictEqual(rpcCalls.at(-1).params.p_investor_updates.beneficiaries, []);
    }

    // Omitted beneficiaries does NOT add key to p_investor_updates
    {
      const { req, res } = makeAdminReqRes({
        method: "PATCH",
        id: "inv_ben",
        body: { firstName: "Updated" }
      });
      await handler(req, res);
      assert.strictEqual(res.getStatus(), 200);
      assert.strictEqual("beneficiaries" in rpcCalls.at(-1).params.p_investor_updates, false);
    }

    console.log("  PASS [2]: PATCH/PUT /api/admin/investors/[id] validates, clears, preserves omission, and forwards beneficiaries to RPC");
  }

  // 3. Dashboard read model returns investor.beneficiaries without altering financial balances
  {
    const preloadedData = {
      asOfDate: "2026-02-15T12:00:00Z",
      rawInvestors: [
        {
          id: "inv_ben",
          portal_username: "benuser",
          first_name: "Ben",
          last_name: "Holder",
          split_pct: 100,
          start_date: "2026-01-01",
          beneficiaries: [
            { name: "Jane Holder", relationship: "Spouse", share_pct: 60 },
            { name: "Sam Holder", relationship: "Child", share_pct: 40 }
          ]
        }
      ],
      accounts: [{ id: "acc_ben", investor_id: "inv_ben", starting_capital: 50000, status: "Active" }],
      depositsSheet: [],
      withdrawalsSheet: [],
      returnsSheet: [
        { year: 2026, month_number: 1, month: "January", gross_return_pct: 3.0, locked: true },
        { year: 2026, month_number: 2, month: "February", gross_return_pct: 0, locked: false }
      ],
      historyTable: [
        { investor_id: "inv_ben", year: 2026, month_number: 1, opening_balance: 50000, ending_balance: 51500, locked: true },
        { investor_id: "inv_ben", year: 2026, month_number: 2, opening_balance: 51500, ending_balance: 51500, locked: false }
      ],
      commissionEarningsTable: [],
      commissionSharesTable: [],
      commissionRulesTable: [],
      cutoverTable: [],
      live: { today: "0.00%", week: "0.00%", month: "0.00%", year: "3.00%", source: "Offline" }
    };

    const dash = await buildInvestorDashboard("benuser", preloadedData, { asOfDate: "2026-02-15T12:00:00Z" });
    assert.strictEqual(dash.summary.currentBalance, 51500);
    assert.deepStrictEqual(dash.investor.beneficiaries, [
      { name: "Jane Holder", relationship: "Spouse", share_pct: 60 },
      { name: "Sam Holder", relationship: "Child", share_pct: 40 }
    ]);
    console.log("  PASS [3]: buildInvestorDashboard surfaces investor.beneficiaries with zero balance side effects");
  }

  // 4. Static checks on SQL migrations, admin.html field ordering, and index.html card
  {
    const colSql = fs.readFileSync(path.join(repoRoot, "supabase/migrations/20261206010000_add_investors_beneficiaries.sql"), "utf8");
    const rpcSql = fs.readFileSync(path.join(repoRoot, "supabase/migrations/20261206020000_update_investor_rpc_beneficiaries.sql"), "utf8");
    const adminHtml = fs.readFileSync(path.join(repoRoot, "admin.html"), "utf8");
    const indexHtml = fs.readFileSync(path.join(repoRoot, "index.html"), "utf8");

    assert.match(colSql, /^\s*BEGIN;/m);
    assert.match(colSql, /^\s*COMMIT;\s*$/m);
    assert.strictEqual(/ADD CONSTRAINT IF NOT EXISTS/i.test(colSql), false);
    assert.strictEqual(/\b(DROP|DELETE|TRUNCATE)\b/i.test(colSql), false);
    assert.match(colSql, /ADD COLUMN IF NOT EXISTS beneficiaries JSONB NOT NULL DEFAULT '\[\]'::jsonb;/);
    assert.match(colSql, /conname = 'investors_beneficiaries_is_array'/);
    assert.match(colSql, /NOTIFY pgrst, 'reload schema';/);

    assert.match(rpcSql, /^\s*BEGIN;/m);
    assert.match(rpcSql, /^\s*COMMIT;\s*$/m);
    assert.match(rpcSql, /SECURITY DEFINER/);
    assert.match(rpcSql, /SET search_path = public, pg_temp/);
    assert.match(rpcSql, /'beneficiaries'/);
    assert.match(rpcSql, /RETURNING to_jsonb\(i\)/);
    assert.strictEqual(/to_jsonb\(\s*[a-zA-Z_][a-zA-Z0-9_]*\.\*\s*\)/.test(rpcSql), false);
    assert.match(rpcSql, /REVOKE ALL ON FUNCTION public\.update_investor_profile_and_accounts_atomic[\s\S]*?FROM PUBLIC;/);
    assert.match(rpcSql, /GRANT EXECUTE ON FUNCTION public\.update_investor_profile_and_accounts_atomic[\s\S]*?TO service_role;/);
    assert.match(rpcSql, /NOTIFY pgrst, 'reload schema';/);

    const drawPos = adminHtml.indexOf('id="field_monthly_draw"');
    const benPos = adminHtml.indexOf('id="beneficiariesRows"');
    const showPerfPos = adminHtml.indexOf('id="field_show_fund_performance"');
    assert.ok(drawPos > -1 && benPos > drawPos && showPerfPos > benPos, "Beneficiaries must sit between Monthly Draw and Show Fund Performance Card");

    assert.ok(indexHtml.includes('id="beneficiariesCard"'), "index.html must include beneficiariesCard");
    assert.ok(indexHtml.includes("function renderBeneficiaries("), "index.html must define renderBeneficiaries");
    console.log("  PASS [4]: SQL migration safety, admin.html placement, and index.html card verified");
  }

  assert.strictEqual(networkCalls.length, 0, `Unexpected network calls: ${JSON.stringify(networkCalls)}`);
  console.log("ALL INVESTOR BENEFICIARIES TESTS PASSED (4/4 suites).");
}

try {
  await run();
} finally {
  globalThis.fetch = originalFetch;
  http.request = originalHttpRequest;
  http.get = originalHttpGet;
  https.request = originalHttpsRequest;
  https.get = originalHttpsGet;
  net.connect = originalNetConnect;
  net.createConnection = originalNetCreateConnection;
}
