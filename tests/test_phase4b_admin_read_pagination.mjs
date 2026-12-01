import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import moduleApi from "node:module";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Enforce offline isolation BEFORE importing any repository module.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.SUPABASE_ANON_KEY;
delete process.env.DATA_SOURCE;
process.env.SESSION_SECRET = "test_phase4b_admin_read_pagination_secret";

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
    throw new Error(`NETWORK_CALL_FORBIDDEN: ${apiName} must not run in offline tests`);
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const SUPABASE_LIB_URL = pathToFileURL(path.join(repoRoot, "lib/supabase.js")).href;

const TARGET_ROUTE_PATHS = [
  "api/admin/commission-shares/index.js",
  "api/admin/investors/index.js",
  "api/admin/deposits/index.js",
  "api/admin/withdrawals/index.js",
  "api/admin/snapshots.js",
  "api/admin/email-recipients/index.js",
  "api/admin/monthly-returns.js"
];

function makeReqRes({ method = "GET", cookie = "", headers = {}, query = {}, body = {} } = {}) {
  const req = {
    method,
    headers: { ...headers, ...(cookie ? { cookie } : {}) },
    query: { ...query },
    body: { ...body }
  };
  const res = {
    statusCode: 200,
    headers: {},
    payload: null,
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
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

function deepFreezeRows(rows) {
  return Object.freeze(rows.map((row) => Object.freeze({ ...row })));
}

function compareValues(a, b, ascending) {
  if (a === b) return 0;
  if (a === null || a === undefined) return ascending ? 1 : -1;
  if (b === null || b === undefined) return ascending ? -1 : 1;
  const cmp = typeof a === "number" && typeof b === "number"
    ? a - b
    : String(a).localeCompare(String(b));
  return ascending ? cmp : -cmp;
}

function projectRow(row, selectCols) {
  if (!selectCols || String(selectCols).trim() === "*") {
    return { ...row };
  }
  const cols = String(selectCols).split(",").map((c) => c.trim()).filter(Boolean);
  const out = {};
  for (const col of cols) {
    if (Object.prototype.hasOwnProperty.call(row, col)) {
      out[col] = row[col];
    }
  }
  return out;
}

/**
 * Strictly read-only multi-page PostgREST mock with configurable serverPageCap (< 1000)
 * and fault injection per (table, requestNumber).
 */
function createInMemoryPaginatedDb(tables, options = {}) {
  const { serverPageCap = 240, onRequest = null } = options;
  const frozenTables = {};
  for (const [name, rows] of Object.entries(tables)) {
    frozenTables[name] = deepFreezeRows(rows);
  }

  const requestCountsByTable = {};
  const queryLog = [];
  const writeAttempts = [];

  function forbidWrite(table, op) {
    writeAttempts.push({ table, op });
    return Promise.reject(new Error(`WRITE_FORBIDDEN: unexpected ${op} on ${table}`));
  }

  return {
    requestCountsByTable,
    queryLog,
    writeAttempts,
    from(table) {
      const state = {
        selectCols: "*",
        orders: [],
        rangeStart: null,
        rangeEnd: null
      };

      const execute = async () => {
        const requestNumber = (requestCountsByTable[table] || 0) + 1;
        requestCountsByTable[table] = requestNumber;

        const snapshot = {
          table,
          requestNumber,
          selectCols: state.selectCols,
          orders: state.orders.map((o) => ({ ...o })),
          rangeStart: state.rangeStart,
          rangeEnd: state.rangeEnd
        };
        queryLog.push(snapshot);

        if (typeof onRequest === "function") {
          const override = onRequest(snapshot);
          if (override !== undefined) {
            return override;
          }
        }

        const source = frozenTables[table];
        assert(source !== undefined, `Unexpected table read: ${table}`);

        let rows = source.map((r) => projectRow(r, state.selectCols));
        if (state.orders.length > 0) {
          rows.sort((a, b) => {
            for (const o of state.orders) {
              const cmp = compareValues(a[o.column], b[o.column], o.ascending);
              if (cmp !== 0) return cmp;
            }
            return 0;
          });
        }

        const start = state.rangeStart ?? 0;
        const end = state.rangeEnd ?? (start + serverPageCap - 1);
        const cap = Math.min(end - start + 1, serverPageCap);
        return {
          data: rows.slice(start, start + cap),
          error: null
        };
      };

      const builder = {
        select(cols = "*") {
          state.selectCols = cols;
          return builder;
        },
        order(column, { ascending = true } = {}) {
          state.orders.push({ column, ascending });
          return builder;
        },
        range(from, to) {
          state.rangeStart = from;
          state.rangeEnd = to;
          return builder;
        },
        insert() { return forbidWrite(table, "insert"); },
        update() { return forbidWrite(table, "update"); },
        upsert() { return forbidWrite(table, "upsert"); },
        delete() { return forbidWrite(table, "delete"); },
        then(onFulfilled, onRejected) {
          return execute().then(onFulfilled, onRejected);
        }
      };

      return builder;
    }
  };
}

/**
 * Loads all 7 Phase 4B admin routes against a live-bound lib/supabase.js shim that
 * delegates paginatedRead() to the REAL lib/supabase.js implementation while routing
 * singleton client reads through harness.getClient().
 * Compatible with Node >=22.15 (registerHooks) and Node 22.0-22.14 (register).
 */
async function loadPhase4BRoutesOffline(harness) {
  const routeUrls = TARGET_ROUTE_PATHS.map((rel) => pathToFileURL(path.join(repoRoot, rel)).href);
  globalThis.__PHASE4B_HARNESS__ = harness;

  const shimUrl = `${SUPABASE_LIB_URL}?phase4b_shim=1`;
  const realSupabaseUrl = `${SUPABASE_LIB_URL}?phase4b_real=1`;

  const shimSource = `
    import { paginatedRead as realPaginatedRead } from ${JSON.stringify(realSupabaseUrl)};

    function makeClientProxy() {
      return new Proxy({}, {
        get(_t, prop) {
          const client = globalThis.__PHASE4B_HARNESS__.getClient();
          if (!client) return undefined;
          const val = client[prop];
          return typeof val === "function" ? val.bind(client) : val;
        }
      });
    }

    export let supabase = makeClientProxy();

    export function __setNullClient(isNull) {
      supabase = isNull ? null : makeClientProxy();
    }

    export async function paginatedRead(table, options = {}) {
      const opts = options && typeof options === "object" && !Array.isArray(options)
        ? { ...options }
        : options;
      if (opts && typeof opts === "object" && !Array.isArray(opts) && !Object.prototype.hasOwnProperty.call(opts, "client")) {
        opts.client = globalThis.__PHASE4B_HARNESS__.getClient();
      }
      return realPaginatedRead(table, opts);
    }

    export async function readSupabaseTable() {
      throw new Error("UNEXPECTED_CALL: 4B endpoints should use paginatedRead rather than readSupabaseTable");
    }
  `;

  let hook = null;
  if (typeof moduleApi.registerHooks === "function") {
    hook = moduleApi.registerHooks({
      resolve(specifier, context, nextResolve) {
        const parent = context.parentURL || "";
        if (routeUrls.some((u) => parent.startsWith(u)) && specifier.endsWith("lib/supabase.js")) {
          return { url: shimUrl, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === shimUrl) {
          return { format: "module", shortCircuit: true, source: shimSource };
        }
        return nextLoad(url, context);
      }
    });
  } else if (typeof moduleApi.register === "function") {
    const loaderSource = `
      const ROUTE_URLS = ${JSON.stringify(routeUrls)};
      const SHIM_URL = ${JSON.stringify(shimUrl)};
      const SHIM_SOURCE = ${JSON.stringify(shimSource)};
      export async function resolve(specifier, context, nextResolve) {
        const parent = context.parentURL || "";
        if (ROUTE_URLS.some((u) => parent.startsWith(u)) && specifier.endsWith("lib/supabase.js")) {
          return { url: SHIM_URL, shortCircuit: true };
        }
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === SHIM_URL) {
          return { format: "module", shortCircuit: true, source: SHIM_SOURCE };
        }
        return nextLoad(url, context);
      }
    `;
    const loaderDataUrl = `data:text/javascript;base64,${Buffer.from(loaderSource, "utf8").toString("base64")}`;
    moduleApi.register(loaderDataUrl, import.meta.url);
  } else {
    throw new Error("Node module hooks API unavailable");
  }

  const cleanup = () => {
    if (hook && typeof hook.deregister === "function") {
      hook.deregister();
    }
    delete globalThis.__PHASE4B_HARNESS__;
  };

  try {
    const shimMod = await import(shimUrl);
    const routes = {
      commissionShares: (await import(`${routeUrls[0]}?phase4b_loaded=1`)).default,
      investors: (await import(`${routeUrls[1]}?phase4b_loaded=1`)).default,
      deposits: (await import(`${routeUrls[2]}?phase4b_loaded=1`)).default,
      withdrawals: (await import(`${routeUrls[3]}?phase4b_loaded=1`)).default,
      snapshots: (await import(`${routeUrls[4]}?phase4b_loaded=1`)).default,
      emailRecipients: (await import(`${routeUrls[5]}?phase4b_loaded=1`)).default,
      monthlyReturns: (await import(`${routeUrls[6]}?phase4b_loaded=1`)).default
    };
    return {
      routes,
      setNullClient: shimMod.__setNullClient,
      cleanup
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function buildLargeSyntheticDatasets() {
  const investors = Array.from({ length: 1040 }, (_, i) => {
    const n = i + 1;
    const isDuplicatePair = n === 1039 || n === 1040;
    return {
      id: `inv_${String(n).padStart(4, "0")}`,
      first_name: `First${String(1041 - n).padStart(4, "0")}`,
      last_name: `Last${n}`,
      email: isDuplicatePair ? "SHARED_TEAM@Example.COM" : `user${n}@example.com`,
      portal_username: `user_${String(n).padStart(4, "0")}`,
      active: n % 2 === 1,
      role: "Investor",
      split_pct: 70,
      start_date: "2026-01-01",
      created_at: `2026-01-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`
    };
  });

  const investorAccounts = Array.from({ length: 1060 }, (_, i) => {
    const n = i + 1;
    const invIdx = ((n - 1) % 1040) + 1;
    return {
      id: `acc_${String(n).padStart(4, "0")}`,
      investor_id: `inv_${String(invIdx).padStart(4, "0")}`,
      name: `Account ${n}`,
      starting_capital: 10000 + n,
      open_date: "2026-01-01",
      status: "Active"
    };
  });

  // First 1,038 investors have active commission_shares; inv_1039 & inv_1040 use legacy commission_rules beyond row 1000
  const commissionShares = Array.from({ length: 1038 }, (_, i) => {
    const n = i + 1;
    return {
      id: `cs_${String(n).padStart(4, "0")}`,
      source_investor_id: `inv_${String(n).padStart(4, "0")}`,
      source_account_id: null,
      recipient_investor_id: `inv_${String(((n) % 1040) + 1).padStart(4, "0")}`,
      commission_percent: 30,
      effective_start_date: "2026-01-01",
      effective_end_date: null,
      status: "active",
      notes: ""
    };
  });

  const commissionRules = Array.from({ length: 1040 }, (_, i) => {
    const n = i + 1;
    return {
      id: `cr_${String(n).padStart(4, "0")}`,
      investor_id: `inv_${String(n).padStart(4, "0")}`,
      recipient_id: `inv_0001`,
      percent: 15
    };
  });

  const deposits = Array.from({ length: 1060 }, (_, i) => {
    const n = i + 1;
    return {
      id: `dep_${String(n).padStart(4, "0")}`,
      investor_id: `inv_${String(((n - 1) % 1040) + 1).padStart(4, "0")}`,
      amount: 1000 + n,
      type: "Wire",
      created_at: `2026-02-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`
    };
  });

  const withdrawals = Array.from({ length: 1055 }, (_, i) => {
    const n = i + 1;
    return {
      id: `wd_${String(n).padStart(4, "0")}`,
      investor_id: `inv_${String(((n - 1) % 1040) + 1).padStart(4, "0")}`,
      amount: 500 + n,
      status: "Completed",
      created_at: `2026-03-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`
    };
  });

  const snapshots = Array.from({ length: 1045 }, (_, i) => {
    const n = i + 1;
    return {
      id: `snap_${String(n).padStart(4, "0")}`,
      investor_id: `inv_${String(((n - 1) % 1040) + 1).padStart(4, "0")}`,
      year: 2026,
      month_number: 10,
      ending_balance: 20000 + n,
      created_at: `2026-04-01T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00Z`
    };
  });

  // 85 years * 12 months = 1,020 rows (> 1,000), inserted shuffled/ascending
  const monthlyReturns = [];
  for (let y = 1942; y <= 2026; y += 1) {
    for (let m = 1; m <= 12; m += 1) {
      monthlyReturns.push({
        year: y,
        month_number: m,
        month: `M${m}`,
        gross_return_pct: Number(((y % 10) + m * 0.1).toFixed(2)),
        locked: y < 2026
      });
    }
  }

  return {
    investors,
    investor_accounts: investorAccounts,
    commission_shares: commissionShares,
    commission_rules: commissionRules,
    deposits,
    withdrawals,
    snapshots,
    monthly_returns: monthlyReturns
  };
}

async function runTests() {
  console.log("=== Phase 4B Admin Read Pagination & Fail-Closed Offline Suite ===");
  const adminCookie = `scff_admin_session=${encodeURIComponent(
    createSession({ adminId: "admin_phase4b", role: "admin" })
  )}`;
  const tables = buildLargeSyntheticDatasets();

  let currentClient = null;
  const loaded = await loadPhase4BRoutesOffline({
    getClient: () => currentClient
  });

  try {
    const { routes, setNullClient } = loaded;

    // -------------------------------------------------------------------------
    // TEST 1: Preserved 401 auth and 405 method guards on all 7 endpoints
    // -------------------------------------------------------------------------
    {
      const unauthChecks = [
        ["commission-shares", routes.commissionShares],
        ["investors", routes.investors],
        ["deposits", routes.deposits],
        ["withdrawals", routes.withdrawals],
        ["snapshots", routes.snapshots],
        ["email-recipients", routes.emailRecipients],
        ["monthly-returns", routes.monthlyReturns]
      ];
      for (const [label, fn] of unauthChecks) {
        const { req, res } = makeReqRes({ method: "GET" });
        await fn(req, res);
        assert.strictEqual(res.statusCode, 401, `${label}: expected 401 without admin session`);
      }

      const methodChecks = [
        ["commission-shares PUT", routes.commissionShares, "PUT"],
        ["investors DELETE", routes.investors, "DELETE"],
        ["deposits DELETE", routes.deposits, "DELETE"],
        ["withdrawals DELETE", routes.withdrawals, "DELETE"],
        ["snapshots POST", routes.snapshots, "POST"],
        ["email-recipients POST", routes.emailRecipients, "POST"],
        ["monthly-returns DELETE", routes.monthlyReturns, "DELETE"]
      ];
      for (const [label, fn, method] of methodChecks) {
        const { req, res } = makeReqRes({ method, cookie: adminCookie });
        await fn(req, res);
        assert.strictEqual(res.statusCode, 405, `${label}: expected 405`);
      }
      console.log("  PASS [1]: Preserved 401 authentication and 405 method guards across all 7 endpoints");
    }

    // -------------------------------------------------------------------------
    // TEST 2: Multi-page (>1,000 rows, serverPageCap=240) pagination + shape fidelity
    // -------------------------------------------------------------------------
    {
      const db = createInMemoryPaginatedDb(tables, { serverPageCap: 240 });
      currentClient = db;

      // 2a. GET /api/admin/commission-shares (singleton + deps injection)
      {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.commissionShares(req, res);
        assert.strictEqual(res.statusCode, 200);
        const list = res.payload?.commission_shares;
        assert(Array.isArray(list), "commission_shares response must be an array");
        // 1038 commission_shares + 2 un-overridden commission_rules (inv_1039, inv_1040) = 1040
        assert.strictEqual(list.length, 1040, `Expected 1040 combined share/rule items, got ${list.length}`);
        const lastShare = list.find((x) => x.id === "cs_1038");
        assert.strictEqual(lastShare?.investor_id, "user_1038");
        assert.strictEqual(lastShare?.recipient_name, "user_1039");
        const tailRule = list.find((x) => x.id === "cr_1040");
        assert.strictEqual(tailRule?.investor_id, "user_1040");
        assert.strictEqual(tailRule?.percent, 15);
        assert(db.requestCountsByTable.commission_shares >= 5);
        assert(db.requestCountsByTable.commission_rules >= 5);
        assert(db.requestCountsByTable.investors >= 5);

        const depsDb = createInMemoryPaginatedDb(tables, { serverPageCap: 240 });
        const depsResPair = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.commissionShares(depsResPair.req, depsResPair.res, { supabase: depsDb });
        assert.strictEqual(depsResPair.res.statusCode, 200);
        assert.strictEqual(depsResPair.res.payload?.commission_shares?.length, 1040);
      }

      // 2b. GET /api/admin/investors (created_at DESC preserved + tail accounts/rules linked)
      {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.investors(req, res);
        assert.strictEqual(res.statusCode, 200);
        const list = res.payload?.investors;
        assert(Array.isArray(list));
        assert.strictEqual(list.length, 1040);
        assert.strictEqual(list[0].id, "inv_1040", "Expected created_at DESC ordering preserved");
        assert.strictEqual(list[list.length - 1].id, "inv_0001");
        assert.strictEqual(list[0].account_id, "acc_1040");
        assert.strictEqual(list[0].starting_capital, 11040);
        assert.strictEqual(list[0].commissionRules.length, 1);
        assert.strictEqual(list[list.length - 1].accounts.length, 2, "inv_0001 owns acc_0001 and acc_1041");
      }

      // 2c. GET /api/admin/deposits (singleton + deps injection, created_at DESC)
      {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.deposits(req, res);
        assert.strictEqual(res.statusCode, 200);
        const list = res.payload?.deposits;
        assert.strictEqual(list.length, 1060);
        assert.strictEqual(list[0].id, "dep_1060");
        assert.strictEqual(list[1059].id, "dep_0001");

        const depsDb = createInMemoryPaginatedDb(tables, { serverPageCap: 240 });
        const depsPair = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.deposits(depsPair.req, depsPair.res, { supabase: depsDb });
        assert.strictEqual(depsPair.res.statusCode, 200);
        assert.strictEqual(depsPair.res.payload?.deposits?.length, 1060);
      }

      // 2d. GET /api/admin/withdrawals (created_at DESC)
      {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.withdrawals(req, res);
        assert.strictEqual(res.statusCode, 200);
        const list = res.payload?.withdrawals;
        assert.strictEqual(list.length, 1055);
        assert.strictEqual(list[0].id, "wd_1055");
        assert.strictEqual(list[1054].id, "wd_0001");
      }

      // 2e. GET /api/admin/snapshots (created_at DESC)
      {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.snapshots(req, res);
        assert.strictEqual(res.statusCode, 200);
        const list = res.payload?.snapshots;
        assert.strictEqual(list.length, 1045);
        assert.strictEqual(list[0].id, "snap_1045");
        assert.strictEqual(list[1044].id, "snap_0001");
      }

      // 2f. GET /api/admin/email-recipients (first_name ASC, >1000 accounts mapped, duplicate email merged)
      {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.emailRecipients(req, res);
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.payload?.success, true);
        // 1038 unique emails + 1 merged duplicate email (inv_1039 & inv_1040) = 1039
        assert.strictEqual(res.payload?.count, 1039);
        assert.strictEqual(res.payload?.recipients?.length, 1039);
        assert.strictEqual(res.payload.recipients[0].id, "inv_1040", "First0001 (inv_1040) sorts first ASC");
        const merged = res.payload.recipients.find((r) => r.email === "shared_team@example.com");
        assert(merged, "Duplicate email must be merged case-insensitively");
        assert.deepStrictEqual(merged.investorIds, ["inv_1040", "inv_1039"]);
        assert.strictEqual(merged.accounts.length, 2, "Accounts from both merged investors must attach beyond 1,000");
        const tailInvRec = res.payload.recipients.find((r) => r.id === "inv_0001");
        assert.strictEqual(tailInvRec?.accounts?.length, 2, "Account beyond row 1,000 (acc_1041) must attach");
      }

      // 2g. GET /api/admin/monthly-returns (year DESC, month_number DESC)
      {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await routes.monthlyReturns(req, res);
        assert.strictEqual(res.statusCode, 200);
        const list = res.payload?.monthlyReturns;
        assert.strictEqual(list.length, 1020);
        assert.deepStrictEqual(
          { y: list[0].year, m: list[0].month_number },
          { y: 2026, m: 12 }
        );
        assert.deepStrictEqual(
          { y: list[1019].year, m: list[1019].month_number },
          { y: 1942, m: 1 }
        );
      }

      assert.strictEqual(db.writeAttempts.length, 0, "Expected zero write attempts");
      console.log("  PASS [2]: Multi-page (>1,000 rows under serverPageCap=240) pagination & shapes verified on all 7 endpoints");
    }

    // -------------------------------------------------------------------------
    // TEST 3: Fail closed (HTTP 500) on EVERY table read (page 1, page 2, and malformed data)
    // -------------------------------------------------------------------------
    {
      const faultCases = [
        { label: "commission-shares / commission_shares", fn: routes.commissionShares, table: "commission_shares" },
        { label: "commission-shares / commission_rules", fn: routes.commissionShares, table: "commission_rules" },
        { label: "commission-shares / investors", fn: routes.commissionShares, table: "investors" },
        { label: "investors / investors", fn: routes.investors, table: "investors" },
        { label: "investors / investor_accounts", fn: routes.investors, table: "investor_accounts" },
        { label: "investors / commission_rules", fn: routes.investors, table: "commission_rules" },
        { label: "deposits / deposits", fn: routes.deposits, table: "deposits" },
        { label: "withdrawals / withdrawals", fn: routes.withdrawals, table: "withdrawals" },
        { label: "snapshots / snapshots", fn: routes.snapshots, table: "snapshots" },
        { label: "email-recipients / investors", fn: routes.emailRecipients, table: "investors" },
        { label: "email-recipients / investor_accounts", fn: routes.emailRecipients, table: "investor_accounts" },
        { label: "monthly-returns / monthly_returns", fn: routes.monthlyReturns, table: "monthly_returns" }
      ];

      for (const tc of faultCases) {
        for (const failReq of [1, 2]) {
          currentClient = createInMemoryPaginatedDb(tables, {
            serverPageCap: 240,
            onRequest: ({ table, requestNumber }) => {
              if (table === tc.table && requestNumber === failReq) {
                return { data: null, error: { message: `synthetic ${tc.table} req ${failReq} error` } };
              }
              return undefined;
            }
          });
          const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
          await tc.fn(req, res);
          assert.strictEqual(
            res.statusCode,
            500,
            `${tc.label} req#${failReq}: must fail closed with 500, got ${res.statusCode}`
          );
          assert(typeof res.payload?.error === "string" && res.payload.error.length > 0);
        }

        // Malformed non-array data on page 2 must also fail closed with 500
        currentClient = createInMemoryPaginatedDb(tables, {
          serverPageCap: 240,
          onRequest: ({ table, requestNumber }) => {
            if (table === tc.table && requestNumber === 2) {
              return { data: { corrupted: true }, error: null };
            }
            return undefined;
          }
        });
        const { req: mReq, res: mRes } = makeReqRes({ method: "GET", cookie: adminCookie });
        await tc.fn(mReq, mRes);
        assert.strictEqual(
          mRes.statusCode,
          500,
          `${tc.label} malformed page 2: must fail closed with 500, got ${mRes.statusCode}`
        );
      }

      // Null client checks (both singleton null and deps.supabase = null)
      setNullClient(true);
      currentClient = null;
      for (const [label, fn] of [
        ["commission-shares (null client)", routes.commissionShares],
        ["investors (null client)", routes.investors],
        ["deposits (null client)", routes.deposits],
        ["withdrawals (null client)", routes.withdrawals],
        ["snapshots (null client)", routes.snapshots],
        ["email-recipients (null client)", routes.emailRecipients],
        ["monthly-returns (null client)", routes.monthlyReturns]
      ]) {
        const { req, res } = makeReqRes({ method: "GET", cookie: adminCookie });
        await fn(req, res);
        assert.strictEqual(res.statusCode, 500, `${label}: expected 500 when Supabase client is null`);
      }
      setNullClient(false);

      const csNullDeps = makeReqRes({ method: "GET", cookie: adminCookie });
      await routes.commissionShares(csNullDeps.req, csNullDeps.res, { supabase: null });
      assert.strictEqual(csNullDeps.res.statusCode, 500);

      const depNullDeps = makeReqRes({ method: "GET", cookie: adminCookie });
      await routes.deposits(depNullDeps.req, depNullDeps.res, { supabase: null });
      assert.strictEqual(depNullDeps.res.statusCode, 500);

      console.log("  PASS [3]: Fail-closed HTTP 500 verified across all 12 table reads (page 1, page 2, malformed, and null client)");
    }

    // -------------------------------------------------------------------------
    // TEST 4: Source regression checks for all 7 endpoints
    // -------------------------------------------------------------------------
    {
      for (const rel of TARGET_ROUTE_PATHS) {
        const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
        assert(src.includes("paginatedRead("), `${rel} must use paginatedRead()`);
      }

      const emailRecSrc = fs.readFileSync(path.join(repoRoot, "api/admin/email-recipients/index.js"), "utf8");
      assert(
        !emailRecSrc.includes("Could not fetch investor accounts"),
        "email-recipients must not swallow investor_accounts errors"
      );

      const investorsSrc = fs.readFileSync(path.join(repoRoot, "api/admin/investors/index.js"), "utf8");
      assert(
        !investorsSrc.includes("accRes.data || []") && !investorsSrc.includes("rulesRes.data || []"),
        "investors/index.js must not fall back silently on investor_accounts or commission_rules failures"
      );

      console.log("  PASS [4]: Source regression checks passed for all 7 endpoints");
    }

    assert.strictEqual(networkCalls.length, 0, `Expected 0 network calls, saw ${networkCalls.length}`);
    console.log("\n=== PHASE 4B ADMIN READ PAGINATION SUITE PASSED (4/4) ===");
  } finally {
    loaded.cleanup();
  }
}

try {
  await runTests();
} finally {
  globalThis.fetch = originalFetch;
  http.request = originalHttpRequest;
  http.get = originalHttpGet;
  https.request = originalHttpsRequest;
  https.get = originalHttpsGet;
  net.connect = originalNetConnect;
  net.createConnection = originalNetCreateConnection;
}
