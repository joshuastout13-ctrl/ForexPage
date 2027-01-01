import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import moduleApi from "node:module";
import net from "node:net";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

// Strict offline isolation before importing any repository module.
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.SUPABASE_ANON_KEY;
delete process.env.DATA_SOURCE;
process.env.SESSION_SECRET = "test_retire_recalculate_all_offline_secret";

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const ENDPOINT_REL_PATH = "api/admin/historical-data/recalculate-all.js";
const ADMIN_HTML_REL_PATH = "admin.html";
const BUILD_ADMIN_REL_PATH = "build-admin.js";

const { createSession } = await import(pathToFileURL(path.join(repoRoot, "lib/auth.js")).href);

async function loadRetiredHandlerWithSupabaseImportTrap() {
  const routeFileUrl = pathToFileURL(path.join(repoRoot, ENDPOINT_REL_PATH)).href;
  const blockedSpecifiers = [];

  let hook = null;
  if (typeof moduleApi.registerHooks === "function") {
    hook = moduleApi.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (
          specifier.includes("supabase") ||
          specifier.includes("recalc-helpers") ||
          specifier.includes("month-state") ||
          specifier.includes("commission-utils")
        ) {
          blockedSpecifiers.push({ specifier, parent: context.parentURL || "" });
          throw new Error(`Retired endpoint must not import ${specifier}`);
        }
        return nextResolve(specifier, context);
      }
    });
  } else if (typeof moduleApi.register === "function") {
    const loaderSource = `
      export async function resolve(specifier, context, nextResolve) {
        if (
          specifier.includes("supabase") ||
          specifier.includes("recalc-helpers") ||
          specifier.includes("month-state") ||
          specifier.includes("commission-utils")
        ) {
          throw new Error("Retired endpoint must not import " + specifier);
        }
        return nextResolve(specifier, context);
      }
    `;
    moduleApi.register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);
  } else {
    throw new Error("Offline test requires Node module.registerHooks() or module.register()");
  }

  try {
    const mod = await import(`${routeFileUrl}?retire_check=1`);
    assert.strictEqual(blockedSpecifiers.length, 0, "Retired endpoint must not resolve database/recalculation modules");
    return mod.default;
  } finally {
    if (hook && typeof hook.deregister === "function") {
      hook.deregister();
    }
  }
}

function makeAdminCookie() {
  const token = createSession({ adminId: "admin_phase4a", role: "admin" });
  return `scff_admin_session=${token}`;
}

function createMockReqRes({ method = "POST", headers = {}, body = {}, authenticated = true } = {}) {
  const req = {
    method,
    query: {},
    headers: authenticated ? { cookie: makeAdminCookie(), ...headers } : { ...headers },
    body
  };

  let statusCode = null;
  let jsonBody = null;
  const responseHeaders = {};

  const res = {
    setHeader(name, value) {
      responseHeaders[String(name).toLowerCase()] = value;
    },
    status(code) {
      statusCode = code;
      return {
        json(payload) {
          jsonBody = payload;
          return res;
        }
      };
    }
  };

  return {
    req,
    res,
    result: () => ({ statusCode, jsonBody, responseHeaders })
  };
}

function createDbAccessTrap() {
  const accesses = [];
  const trapProxy = new Proxy(
    {},
    {
      get(_target, prop) {
        accesses.push(String(prop));
        throw new Error(`Database client property "${String(prop)}" must never be touched by retired recalculate-all`);
      }
    }
  );
  return { supabase: trapProxy, accesses };
}

function createMockClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) set.delete(c);
        else set.add(c);
      } else if (force) {
        set.add(c);
      } else {
        set.delete(c);
      }
    },
    contains: (c) => set.has(c)
  };
}

function createMockElement(id = "", initialText = "") {
  const listeners = new Map();
  return {
    id,
    innerHTML: "",
    textContent: initialText,
    value: "",
    checked: false,
    disabled: false,
    dataset: {},
    style: {},
    files: [],
    classList: createMockClassList(),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    hasListeners(type) {
      return (listeners.get(type) || []).length > 0;
    },
    async dispatchEvent(type, event = {}) {
      const fns = listeners.get(type) || [];
      for (const fn of fns) {
        await fn(event);
      }
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    scrollIntoView() {},
    remove() {},
    appendChild() {}
  };
}

function createAdminHarness() {
  const html = fs.readFileSync(path.join(repoRoot, ADMIN_HTML_REL_PATH), "utf8");
  const scriptStart = html.indexOf("<script>");
  const scriptEnd = html.lastIndexOf("</script>");
  assert(scriptStart !== -1 && scriptEnd > scriptStart, "Could not locate inline <script> in admin.html");

  let scriptBody = html.slice(scriptStart + "<script>".length, scriptEnd);
  assert(scriptBody.trimEnd().endsWith("init();"), "Expected admin.html inline script to end with init();");
  scriptBody = scriptBody.replace(/init\(\);\s*$/, "");
  scriptBody += `
    globalThis.__ADMIN_RETIRE_HARNESS__ = {
      state,
      api,
      loadTab
    };
  `;

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const initial = id === "totalPlatformValue" ? "$0.00" : (id === "totalPlatformAccounts" ? "0" : "");
      elements.set(id, createMockElement(id, initial));
    }
    return elements.get(id);
  };

  const alerts = [];
  const fetchLog = [];
  let fetchHandler = async () => {
    throw new Error("No fake fetchHandler configured");
  };

  const mockDocument = {
    body: {
      classList: createMockClassList(),
      appendChild() {}
    },
    getElementById: getEl,
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag) {
      return createMockElement(tag);
    }
  };

  const context = {
    console: { log() {}, warn() {}, error() {} },
    document: mockDocument,
    window: { location: { reload() {} } },
    alert(msg) {
      alerts.push(String(msg));
    },
    confirm: () => true,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    TypeError,
    SyntaxError,
    JSON,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    parseFloat,
    parseInt,
    isNaN,
    fetch: async (url, opts = {}) => {
      fetchLog.push({ url: String(url), method: (opts.method || "GET").toUpperCase() });
      return fetchHandler(url, opts);
    }
  };
  context.globalThis = context;

  vm.runInNewContext(scriptBody, context, { filename: "admin.html" });

  return {
    html,
    ...context.__ADMIN_RETIRE_HARNESS__,
    getEl,
    alerts,
    fetchLog,
    setFetchHandler(fn) {
      fetchHandler = fn;
    }
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    }
  };
}

async function runTests() {
  console.log("=== Phase 4A: Retire Legacy Recalculate-All Offline Tests ===");

  const handler = await loadRetiredHandlerWithSupabaseImportTrap();

  // -------------------------------------------------------------------------
  // TEST 1: Unauthenticated and bypass-header calls fail closed with 401
  // -------------------------------------------------------------------------
  {
    const dbTrap = createDbAccessTrap();
    const unauth = createMockReqRes({ method: "POST", authenticated: false });
    await handler(unauth.req, unauth.res, { supabase: dbTrap.supabase });
    assert.strictEqual(unauth.result().statusCode, 401, "Unauthenticated request must return 401");
    assert.deepStrictEqual(unauth.result().jsonBody, { error: "Unauthorized" });

    const bypass = createMockReqRes({
      method: "POST",
      authenticated: false,
      headers: { "x-bypass-auth": "temp-bypass" }
    });
    await handler(bypass.req, bypass.res, { supabase: dbTrap.supabase });
    assert.strictEqual(bypass.result().statusCode, 401, "x-bypass-auth must return 401");
    assert.deepStrictEqual(bypass.result().jsonBody, { error: "Unauthorized" });
    assert.strictEqual(dbTrap.accesses.length, 0, "Auth checks must not access Supabase client");

    console.log("  PASS [1]: Unauthenticated & bypass attempts fail closed (HTTP 401, zero DB access)");
  }

  // -------------------------------------------------------------------------
  // TEST 2: Authenticated calls return HTTP 410 RECALCULATE_ALL_RETIRED across
  //         methods, payloads, and candidate env flags with zero DB work
  // -------------------------------------------------------------------------
  {
    const candidateEnvKeys = [
      "DATA_SOURCE",
      "ACCOUNTING_FINALIZATION_ENABLED",
      "ENABLE_RECALCULATE_ALL",
      "RECALCULATE_ALL_ENABLED",
      "ALLOW_RECALCULATE_ALL",
      "LEGACY_RECALCULATE_ALL_ENABLED"
    ];
    const previousEnv = new Map();
    for (const k of candidateEnvKeys) {
      previousEnv.set(k, process.env[k]);
      process.env[k] = k === "DATA_SOURCE" ? "supabase" : "true";
    }

    try {
      const dbTrap = createDbAccessTrap();
      for (const method of ["POST", "GET", "PUT", "PATCH", "DELETE"]) {
        const call = createMockReqRes({
          method,
          authenticated: true,
          body: {
            year: 2026,
            allowHistoricalCommissionCorrection: true,
            allowLockedHistoryOverride: true,
            auditReason: "legacy_override_attempt"
          }
        });

        await handler(call.req, call.res, { supabase: dbTrap.supabase });
        const { statusCode, jsonBody, responseHeaders } = call.result();
        assert.strictEqual(statusCode, 410, `Authenticated ${method} must return HTTP 410`);
        assert.strictEqual(jsonBody?.code, "RECALCULATE_ALL_RETIRED", `${method} must return code RECALCULATE_ALL_RETIRED`);
        assert.match(String(jsonBody?.error || ""), /^RECALCULATE_ALL_RETIRED:/);
        assert.match(String(responseHeaders["cache-control"] || ""), /no-store/);
      }

      assert.strictEqual(dbTrap.accesses.length, 0, "Retired handler must perform zero database reads or writes");
    } finally {
      for (const [k, v] of previousEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    console.log("  PASS [2]: Authenticated requests return HTTP 410 RECALCULATE_ALL_RETIRED across all methods/flags with zero DB operations");
  }

  // -------------------------------------------------------------------------
  // TEST 3: Static verification of endpoint source (no Supabase client, no DB calls, no env flags)
  // -------------------------------------------------------------------------
  {
    const endpointSrc = fs.readFileSync(path.join(repoRoot, ENDPOINT_REL_PATH), "utf8");
    assert.strictEqual(/lib\/supabase/.test(endpointSrc), false, "Retired endpoint must not import lib/supabase");
    assert.strictEqual(/@supabase\/supabase-js/.test(endpointSrc), false, "Retired endpoint must not import @supabase/supabase-js");
    assert.strictEqual(/\bcreateClient\b/.test(endpointSrc), false, "Retired endpoint must not reference createClient");
    assert.strictEqual(/\.from\s*\(/.test(endpointSrc), false, "Retired endpoint must not contain .from() calls");
    assert.strictEqual(/\.rpc\s*\(/.test(endpointSrc), false, "Retired endpoint must not contain .rpc() calls");
    assert.strictEqual(/\bpaginatedRead\b/.test(endpointSrc), false, "Retired endpoint must not call paginatedRead");
    assert.strictEqual(/\bprocess\.env\b/.test(endpointSrc), false, "Retired endpoint must not read process.env re-enable flags");

    console.log("  PASS [3]: Endpoint source has zero Supabase client, DB query/write, or env re-enable code");
  }

  // -------------------------------------------------------------------------
  // TEST 4: UI & generator verification (admin.html + build-admin.js + vm DOM check)
  // -------------------------------------------------------------------------
  {
    const harness = createAdminHarness();
    const buildAdminSrc = fs.readFileSync(path.join(repoRoot, BUILD_ADMIN_REL_PATH), "utf8");

    for (const [label, src] of [
      [ADMIN_HTML_REL_PATH, harness.html],
      [BUILD_ADMIN_REL_PATH, buildAdminSrc]
    ]) {
      assert.strictEqual(/recalcAllBtn/.test(src), false, `${label} must not contain recalcAllBtn`);
      assert.strictEqual(/Recalculate ALL Investors/i.test(src), false, `${label} must not contain 'Recalculate ALL Investors'`);
      assert.strictEqual(/recalculate-all/.test(src), false, `${label} must not invoke /api/admin/historical-data/recalculate-all`);
    }

    // Confirm no click handler was attached to recalcAllBtn during admin script initialization
    assert.strictEqual(
      harness.getEl("recalcAllBtn").hasListeners("click"),
      false,
      "admin.html must not register any click handler on recalcAllBtn"
    );
    await harness.getEl("recalcAllBtn").dispatchEvent("click", {});
    assert.strictEqual(harness.fetchLog.length, 0, "Clicking non-existent recalcAllBtn must trigger zero API calls");

    // Confirm Monthly Accounting Preview / Finalize markup and handlers stay intact
    assert.match(harness.html, /id="accountingPreviewView"/, "Monthly Accounting Preview view must remain intact");
    assert.match(harness.html, /generateAccountingPreview/, "Monthly Accounting Preview workflow must remain intact");

    // Confirm saving a Monthly Return never invokes /api/admin/historical-data/recalculate-all
    harness.setFetchHandler(async (url) => {
      const u = String(url);
      if (u === "/api/admin/monthly-returns") {
        return jsonResponse(200, { success: true, monthlyReturns: [] });
      }
      if (u === "/api/admin/accounts") {
        return jsonResponse(200, { accounts: [{ id: "acc_1", investor_id: "inv_1", current_balance: 1000, status: "Active" }] });
      }
      if (u === "/api/admin/investors") {
        return jsonResponse(200, { investors: [{ id: "inv_1", first_name: "Test", last_name: "User" }] });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    });

    harness.state.tab = "returns";
    harness.state.accountsAvailable = true;
    harness.getEl("formAction").value = "add";
    harness.getEl("formId").value = "";
    harness.getEl("field_month").value = "October";
    harness.getEl("field_year").value = "2026";
    harness.getEl("field_gross_return_pct").value = "3.05";

    await harness.getEl("entityForm").dispatchEvent("submit", { preventDefault() {} });

    assert.strictEqual(harness.alerts.length, 0, `Unexpected admin alert: ${harness.alerts.join("; ")}`);
    assert.deepStrictEqual(
      harness.fetchLog.map((entry) => `${entry.method} ${entry.url}`),
      [
        "POST /api/admin/monthly-returns",
        "GET /api/admin/monthly-returns"
      ],
      "Saving monthly return must only post and reload monthly-returns (never call recalculate-all)"
    );

    console.log("  PASS [4]: Retired button/handlers removed from admin.html & build-admin.js and verified via vm UI execution");
  }

  // -------------------------------------------------------------------------
  // TEST 5: Zero network calls confirmed
  // -------------------------------------------------------------------------
  assert.strictEqual(networkCalls.length, 0, `Expected zero real network calls, saw ${JSON.stringify(networkCalls)}`);
  console.log("  PASS [5]: Zero network calls confirmed");
  console.log("=== ALL RETIRE RECALCULATE-ALL OFFLINE TESTS PASSED (5/5) ===");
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
