import { CONFIG } from "./config.js";
import { readSheet, num } from "./sheets.js";

/**
 * Cached Myfxbook API session token.
 * Sessions last 1 month and are IP-bound.
 * We refresh every 24h to be safe.
 */
let cachedSession = null;
let sessionExpiry = 0;

const MYFXBOOK_API = "https://www.myfxbook.com/api";

async function fetchWithTimeout(url, timeoutMs = 15000, fetchFn = fetch) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Logs into the Myfxbook API and returns a session token.
 */
async function myfxbookLogin() {
  const { myfxbookEmail, myfxbookPassword } = CONFIG;

  if (!myfxbookEmail || !myfxbookPassword) {
    throw new Error("MYFXBOOK_EMAIL and MYFXBOOK_PASSWORD env vars are required");
  }

  // Reuse cached session if still valid
  if (cachedSession && Date.now() < sessionExpiry) {
    return cachedSession;
  }

  const url = `${MYFXBOOK_API}/login.json?email=${encodeURIComponent(myfxbookEmail)}&password=${encodeURIComponent(myfxbookPassword)}`;
  const res = await fetchWithTimeout(url, 15000);
  const data = await res.json();

  if (data.error) {
    throw new Error(`Myfxbook login failed: ${data.message}`);
  }

  // The API returns the session already URL-encoded; store it as-is for direct use in URLs
  cachedSession = data.session;
  // Cache for 24 hours (sessions last 1 month, but we refresh daily)
  sessionExpiry = Date.now() + 24 * 60 * 60 * 1000;

  console.log("[Myfxbook API] Login successful, session cached");
  return cachedSession;
}

/**
 * Fetches ForEx Investment Tracker data from Myfxbook's watched accounts.
 * The account must be in the user's watchlist on Myfxbook.
 *
 * API returns: { id, name, gain, drawdown, demo, change }
 */
async function fetchWatchedAccount(session) {
  const url = `${MYFXBOOK_API}/get-watched-accounts.json?session=${session}`;
  const res = await fetchWithTimeout(url, 15000);
  const data = await res.json();

  if (data.error) {
    // Session might be expired, clear cache
    cachedSession = null;
    sessionExpiry = 0;
    throw new Error(`Myfxbook get-watched-accounts failed: ${data.message}`);
  }

  const accounts = data.accounts || [];
  if (accounts.length === 0) {
    throw new Error("No watched accounts found. Please add the fund account to your Myfxbook watchlist.");
  }

  // Find the fund by name or configured account ID
  const targetId = CONFIG.myfxbookAccountId;
  let account;

  if (targetId) {
    account = accounts.find((a) => String(a.id) === String(targetId));
  }

  if (!account) {
    // Try matching by name
    account = accounts.find((a) =>
      (a.name || "").toLowerCase().includes("stone")
    );
  }

  // Fallback to first watched account
  if (!account) {
    account = accounts[0];
  }

  return account;
}

/**
 * Fetches live performance metrics from Myfxbook API (watched accounts).
 * Falls back to Google Sheets' "Live_Performance" tab if API fails.
 *
 * The watched-accounts API provides: gain (total %), drawdown (%), change.
 * We map these to the format the dashboard expects.
 */
export async function getMyfxbookLive({
  previewMode = false,
  skipScraper = false,
  preserveMissing = false,
  readTable = null,
  fetchScrapeDo = null,
  retryDelayMs = 1500
} = {}) {
  const result = {
    today: "0.00%",
    week: "0.00%",
    month: "0.00%",
    year: "0.00%",
    gain: "0.00%",
    absGain: "0.00%",
    daily: "0.00%",
    monthly: "0.00%",
    drawdown: "0.00%",
    lastUpdated: null,
    fetchedAt: null,
    source: "Hybrid (Sheets + API)",
    isLiveScraped: false,
    scrapeErrors: []
  };

  // 1. Fetch Performance Overrides (Source of Truth for Today, Week, Month, Year)
  const useSupabase = process.env.DATA_SOURCE === "supabase";
  const sourceName = useSupabase ? "Supabase" : "Google Sheets";

  try {
    let sourceData = [];
    if (typeof readTable === "function") {
      sourceData = await readTable("live_performance");
    } else if (useSupabase) {
      const { readSupabaseTable } = await import("./supabase.js");
      sourceData = await readSupabaseTable("live_performance");
    } else {
      sourceData = await readSheet(CONFIG.tabs.livePerformance);
    }

    const fmt = (v) => {
      const n = parseFloat(String(v).replace(/[%\s]/g, ""));
      if (isNaN(n)) return "0.00%";
      return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
    };

    let latestUpdatedMs = 0;
    sourceData.forEach((row) => {
      // Normalize metric name (e.g. "This Week" -> "thisweek")
      const metric = String(
        row.metric ||
        row.Metric ||
        row.liveperformancemyfxbookfeedormanualfallbackmetric ||
        row["Live Performance (Myfxbook feed or manual fallback) Metric"] ||
        ""
      ).toLowerCase().replace(/[^a-z0-9]/g, "");

      const val = fmt(
        row.value !== undefined ? row.value :
        row.Value !== undefined ? row.Value :
        row.valuepct !== undefined ? row.valuepct :
        row.value_pct !== undefined ? row.value_pct :
        row["Value %"] !== undefined ? row["Value %"] :
        "0.00%"
      );

      const rawTs = row.last_updated ?? row.lastupdated ?? row.updated_at ?? row.updatedat;
      if (rawTs) {
        const parsedMs = Date.parse(rawTs);
        if (Number.isFinite(parsedMs) && parsedMs > latestUpdatedMs) {
          latestUpdatedMs = parsedMs;
        }
      }
      
      if (metric === "today") result.today = val;
      if (metric === "thisweek" || metric === "week") result.week = val;
      if (metric === "thismonth" || metric === "month") result.month = val;
      if (metric === "thisyear" || metric === "year") result.year = val;
      if (metric === "gain") result.gain = val;
    });
    if (latestUpdatedMs > 0) {
      const tsIso = new Date(latestUpdatedMs).toISOString();
      result.lastUpdated = tsIso;
      result.fetchedAt = tsIso;
    }
    console.log(`[Myfxbook] Initialized metrics from ${sourceName}: today=${result.today}, week=${result.week}, month=${result.month}, year=${result.year}`);
  } catch (err) {
    console.error(`[Myfxbook] ${sourceName} performance fetch failed:`, err.message);
  }

  // 2. Fetch Myfxbook API Data (Best source for real-time total Gain and Drawdown)
  if (CONFIG.myfxbookEmail && CONFIG.myfxbookPassword) {
    try {
      const session = await myfxbookLogin();
      const account = await fetchWatchedAccount(session);

      const fmtPct = (v) => {
        const n = parseFloat(v);
        if (isNaN(n)) return "0.00%";
        return `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
      };

      // Real-time Gain and Drawdown from API
      result.gain = fmtPct(account.gain);
      result.absGain = fmtPct(account.gain);
      result.drawdown = `${parseFloat(account.drawdown || 0).toFixed(2)}%`;
      result.accountName = account.name || "N/A";

      // Do NOT reuse account.gain for result.year (period metrics must remain strictly isolated).

      // We explicitly DO NOT use account.change as daily gain here, 
      // as the Myfxbook "watched accounts" API often returns the total gain in the change field.
      // The daily/weekly/monthly metrics should come from the Google Sheet for accuracy.

      console.log(`[Myfxbook API] Real-time total gain merged: ${result.gain}`);
    } catch (err) {
      console.error("[Myfxbook API] Error fetching real-time gain:", err.message);
      result.source = "Google Sheets (Final Fallback)";
    }
  }
  
  // 3. Scrape.do Metrics (High-fidelity data for Today, Week, Month, Year)
  const hasAnyValidPeriodMetric = (m) =>
    Boolean(m) &&
    [m.today, m.week, m.month, m.year].some(
      (v) => v !== null && v !== undefined && v !== "" && v !== "N/A" && v !== "NOT FOUND"
    );

  if ((CONFIG.scrapedotdoToken || typeof fetchScrapeDo === "function") && !skipScraper) {
    try {
      const scraperData = typeof fetchScrapeDo === "function"
        ? await fetchScrapeDo()
        : await fetchScrapeDoMetrics({ retryDelayMs });
      if (!hasAnyValidPeriodMetric(scraperData)) {
        throw new Error("Scrape.do returned HTML without parseable period metrics");
      }

      const updateIfValid = (key, val) => {
        if (val !== null && val !== undefined && val !== "" && val !== "N/A" && val !== "NOT FOUND") {
          result[key] = val;
        }
      };

      updateIfValid("today", scraperData.today);
      updateIfValid("week", scraperData.week);
      updateIfValid("month", scraperData.month);
      updateIfValid("year", scraperData.year);

      const scrapedAtIso = new Date().toISOString();
      result.fetchedAt = scrapedAtIso;
      result.lastUpdated = scrapedAtIso;
      result.source = "Myfxbook (Scrape.do)";
      result.isLiveScraped = true;
      
      // PERSIST TO DATABASE (skip in preview mode)
      if (!previewMode) {
        const { updateLivePerformance, syncOpenMonthlyReturn } = await import("./supabase.js");
        await updateLivePerformance(scraperData, { preserveMissing, source: result.source });
        if (scraperData.month) {
          await syncOpenMonthlyReturn(scraperData.month);
        }
        console.log("[Myfxbook] Real-time periodic metrics merged and synced to Supabase via Scrape.do");
      } else {
        console.log("[Myfxbook] Preview mode — skipping Supabase write");
      }
    } catch (err) {
      console.error("[Myfxbook] Scrape.do scraper failed:", err.message);
      result.scrapeErrors.push(`Scrape.do: ${err.message}`);
    }
  } 
  
  if (CONFIG.zenrowsApiKey && (!CONFIG.scrapedotdoToken || result.source !== "Myfxbook (Scrape.do)") && !skipScraper) {
    // Fallback to ZenRows if configured
    try {
      const zenrowsData = await fetchZenRowsMetrics();
      if (!hasAnyValidPeriodMetric(zenrowsData)) {
        throw new Error("ZenRows returned HTML without parseable period metrics");
      }
      const updateIfValid = (key, val) => {
        if (val !== null && val !== undefined && val !== "" && val !== "N/A" && val !== "NOT FOUND") {
          result[key] = val;
        }
      };

      updateIfValid("today", zenrowsData.today);
      updateIfValid("week", zenrowsData.week);
      updateIfValid("month", zenrowsData.month);
      updateIfValid("year", zenrowsData.year);

      const scrapedAtIso = new Date().toISOString();
      result.fetchedAt = scrapedAtIso;
      result.lastUpdated = scrapedAtIso;
      result.source = "Myfxbook (ZenRows)";
      result.isLiveScraped = true;

      // PERSIST TO DATABASE (skip in preview mode)
      if (!previewMode) {
        const { updateLivePerformance, syncOpenMonthlyReturn } = await import("./supabase.js");
        await updateLivePerformance(zenrowsData, { preserveMissing, source: result.source });
        if (zenrowsData.month) {
          await syncOpenMonthlyReturn(zenrowsData.month);
        }
        console.log("[Myfxbook] Real-time periodic metrics merged and synced to Supabase via ZenRows");
      } else {
        console.log("[Myfxbook] Preview mode — skipping Supabase write");
      }
    } catch (err) {
      console.error("[Myfxbook] ZenRows fallback failed:", err.message);
      result.scrapeErrors.push(`ZenRows: ${err.message}`);
    }
  }

  return result;
}

/**
 * Extracts a single periodic metric ("Today", "This Week", "This Month", "This Year")
 * from Myfxbook HTML strictly within its own table row/cell.
 * Never tunnels across </tr> or subsequent <td> cells when Myfxbook renders "-" on rollover.
 */
export function extractMyfxbookPeriodMetric(html, label) {
  if (!html || !label) return null;
  const escapedLabel = String(label).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cellRegex = new RegExp(
    `<td[^>]*>\\s*${escapedLabel}\\s*<\\/td>(?:(?!<\\/tr>|<td\\b)[\\s\\S])*?<td[^>]*>((?:(?!<\\/td>|<\\/tr>)[\\s\\S])*?)<\\/td>`,
    "i"
  );
  const cellMatch = html.match(cellRegex);
  if (!cellMatch) return null;

  const cellHtml = cellMatch[1];
  const pctMatch =
    cellHtml.match(/<span[^>]*>\s*([+-]?[0-9]*\.?[0-9]+)\s*%/i) ||
    cellHtml.match(/([+-]?[0-9]+\.?[0-9]*)\s*%/);
  if (pctMatch) {
    const n = parseFloat(pctMatch[1]);
    return isNaN(n) ? null : `${n >= 0 ? "+" : ""}${n.toFixed(2)}%`;
  }

  const strippedText = cellHtml.replace(/<[^>]+>/g, "").trim();
  if (/^[-—–]+$/.test(strippedText)) {
    // Documented Myfxbook source semantics: a dash indicates missing / no trade data for this period,
    // NOT a measured return of 0.00%. We preserve source semantics and return null (do not treat missing data as zero).
    return null;
  }

  return null;
}

/**
 * Scrapes detailed periodic metrics from the Myfxbook public page using Scrape.do,
 * retrying once on transient upstream 5xx/429/network errors.
 */
export async function fetchScrapeDoMetrics({ token = CONFIG.scrapedotdoToken, fetchFn = fetch, retryDelayMs = 1500, timeoutMs = 45000 } = {}) {
  const params = new URLSearchParams({
    token,
    url: CONFIG.myfxbookUrl,
    super: "true",
    render: "true"
  });

  const url = `https://api.scrape.do?${params.toString()}`;
  const maxAttempts = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, timeoutMs, fetchFn);
      if (!res.ok) {
        const retryableStatus = res.status >= 500 || res.status === 429;
        const err = new Error(`Scrape.do API error: ${res.status}`);
        if (retryableStatus && attempt < maxAttempts) {
          lastError = err;
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        throw err;
      }

      const html = await res.text();
      return {
        today: extractMyfxbookPeriodMetric(html, "Today"),
        week: extractMyfxbookPeriodMetric(html, "This Week"),
        month: extractMyfxbookPeriodMetric(html, "This Month"),
        year: extractMyfxbookPeriodMetric(html, "This Year")
      };
    } catch (err) {
      lastError = err;
      const statusMatch = String(err?.message || "").match(/Scrape\.do API error:\s*(\d+)/);
      const nonRetryableHttp = statusMatch && Number(statusMatch[1]) < 500 && Number(statusMatch[1]) !== 429;
      if (nonRetryableHttp || attempt >= maxAttempts) {
        throw err;
      }
      if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  throw lastError || new Error("Scrape.do API request failed");
}

/**
 * Scrapes detailed periodic metrics from the Myfxbook public page using ZenRows.
 * @deprecated Use fetchScrapeDoMetrics instead
 */
async function fetchZenRowsMetrics() {
  const params = new URLSearchParams({
    url: CONFIG.myfxbookUrl,
    apikey: CONFIG.zenrowsApiKey,
    js_render: "true",
    premium_proxy: "true",
    antibot: "true"
  });

  const url = `https://api.zenrows.com/v1/?${params.toString()}`;
  const res = await fetchWithTimeout(url, 45000);
  
  if (!res.ok) {
    throw new Error(`ZenRows API error: ${res.status}`);
  }

  const html = await res.text();

  return {
    today: extractMyfxbookPeriodMetric(html, "Today"),
    week: extractMyfxbookPeriodMetric(html, "This Week"),
    month: extractMyfxbookPeriodMetric(html, "This Month"),
    year: extractMyfxbookPeriodMetric(html, "This Year")
  };
}

/**
 * Extracts the month-specific gross return percentage from Myfxbook's
 * "Monthly Analytics" (`#monthlyAnalyticsContainerDiv` / `#monthlyCont`) Highcharts SVG.
 *
 * Strictly matches:
 * - `#monthlyAnalyticsContainerDiv` / `#monthlyCont` container
 * - Active year tab (`#monthlyChartTabs` active `a[name="yearTab"]` == `year`, if tabs are present)
 * - Monthly Gain (Change) mode (`#showChangeCheck` checked if present, never Profit/Lots/Pips)
 * - Exact `<ShortMonth> <Year>, <number>.` SVG `aria-label`
 *
 * Returns `{ available: false, reason, targetYear, targetMonth, grossReturnPct: null }`
 * when unavailable/missing — NEVER substitutes `0` or overview scraper values.
 * A genuine 0% bar (`"Dec 2026, 0."`) returns `{ available: true, ..., grossReturnPct: 0 }`.
 */
export function extractMyfxbookMonthlyAnalysisMetric(html, { year, month } = {}) {
  const targetYear = Number(year);
  const targetMonth = Number(month);
  if (!Number.isInteger(targetYear) || !Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
    return {
      available: false,
      reason: "INVALID_TARGET_PERIOD",
      targetYear: year ?? null,
      targetMonth: month ?? null,
      grossReturnPct: null
    };
  }

  if (!html || typeof html !== "string") {
    return {
      available: false,
      reason: "EMPTY_HTML",
      targetYear,
      targetMonth,
      grossReturnPct: null
    };
  }

  const containerIdx = html.search(/id=["']monthlyAnalyticsContainerDiv["']/i);
  const contIdx = html.search(/id=["']monthlyCont["']/i);
  if (containerIdx === -1 && contIdx === -1) {
    return {
      available: false,
      reason: "MONTHLY_ANALYSIS_CONTAINER_MISSING",
      targetYear,
      targetMonth,
      grossReturnPct: null
    };
  }

  const sectionHtml = html.slice(containerIdx !== -1 ? containerIdx : contIdx, (containerIdx !== -1 ? containerIdx : contIdx) + 250000);

  // Verify active year tab when #monthlyChartTabs is rendered (ignore Bootstrap tabdrop wrapper <li>)
  const tabsScope = contIdx !== -1 && containerIdx !== -1 && contIdx > containerIdx
    ? sectionHtml.slice(0, contIdx - containerIdx)
    : sectionHtml;
  const activeLiMatches = [...tabsScope.matchAll(/<li[^>]*class=["'][^"']*\bactive\b[^"']*["'][^>]*>\s*<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
  const activeYearTab = activeLiMatches.find((m) => /\bname=["']yearTab["']/i.test(m[1]));
  if (activeYearTab) {
    const activeYearAttr = activeYearTab[1].match(/\bvalue=["'](\d{4})["']/i);
    const activeYearText = activeYearTab[2].replace(/<[^>]+>/g, "").trim();
    const activeYear = activeYearAttr ? Number(activeYearAttr[1]) : Number(activeYearText);
    if (Number.isInteger(activeYear) && activeYear > 1900 && activeYear !== targetYear) {
      return {
        available: false,
        reason: "MONTHLY_ANALYSIS_YEAR_MISMATCH",
        activeYear,
        targetYear,
        targetMonth,
        grossReturnPct: null
      };
    }
  }

  // Verify Change (%) mode if radio control is present, and reject Profit/Lots/Pips charts
  const changeCheckMatch = sectionHtml.match(/<input[^>]*id=["']showChangeCheck["'][^>]*>/i);
  if (changeCheckMatch && !/\bchecked\b/i.test(changeCheckMatch[0])) {
    return {
      available: false,
      reason: "MONTHLY_ANALYSIS_WRONG_METRIC_MODE",
      targetYear,
      targetMonth,
      grossReturnPct: null
    };
  }

  const chartSlice = contIdx !== -1
    ? html.slice(contIdx, contIdx + 180000)
    : sectionHtml;

  if (/\bMonthly\s+(?:Profit|Lots|Pips)\b/i.test(chartSlice) && !/\bMonthly\s+Gain\b/i.test(chartSlice)) {
    return {
      available: false,
      reason: "MONTHLY_ANALYSIS_WRONG_METRIC_MODE",
      targetYear,
      targetMonth,
      grossReturnPct: null
    };
  }

  const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const shortMonth = SHORT_MONTHS[targetMonth - 1];
  const labelRegex = new RegExp(
    `aria-label=["']\\s*${shortMonth}\\s+${targetYear},\\s*([+-]?\\d+(?:\\.\\d+)?)\\.?\\s*["']`,
    "i"
  );
  const match = chartSlice.match(labelRegex);
  if (!match) {
    return {
      available: false,
      reason: "MONTHLY_ANALYSIS_MONTH_NOT_FOUND",
      targetYear,
      targetMonth,
      grossReturnPct: null
    };
  }

  const pct = Number(match[1]);
  if (!Number.isFinite(pct)) {
    return {
      available: false,
      reason: "MONTHLY_ANALYSIS_INVALID_VALUE",
      targetYear,
      targetMonth,
      grossReturnPct: null
    };
  }

  return {
    available: true,
    targetYear,
    targetMonth,
    grossReturnPct: pct,
    rawLabel: `${shortMonth} ${targetYear}, ${match[1]}`,
    source: "MYFXBOOK_MONTHLY_ANALYSIS"
  };
}

/**
 * Fetches the month-specific gross return percentage from Myfxbook's Monthly Analytics
 * section via Scrape.do (`playWithBrowser` scrolling `#monthlyAnalyticsContainerDiv`
 * into view and selecting the requested year tab).
 *
 * Fails closed (`available: false, grossReturnPct: null`) on missing token, HTTP/network
 * failure, or unparseable/missing month bar. Never falls back to overview scraper `0`.
 */
export async function fetchMyfxbookMonthlyAnalysisReturn({
  year,
  month,
  token = CONFIG.scrapedotdoToken,
  targetUrl = CONFIG.myfxbookUrl,
  fetchFn = fetch,
  retryDelayMs = 1500,
  timeoutMs = 60000
} = {}) {
  const targetYear = Number(year);
  const targetMonth = Number(month);
  if (!Number.isInteger(targetYear) || !Number.isInteger(targetMonth) || targetMonth < 1 || targetMonth > 12) {
    return {
      available: false,
      reason: "INVALID_TARGET_PERIOD",
      targetYear: year ?? null,
      targetMonth: month ?? null,
      grossReturnPct: null
    };
  }

  if (!token) {
    return {
      available: false,
      reason: "SCRAPER_TOKEN_MISSING",
      targetYear,
      targetMonth,
      grossReturnPct: null
    };
  }

  const playWithBrowser = JSON.stringify([
    {
      Action: "Execute",
      Execute: `(() => { const container = document.getElementById('monthlyAnalyticsContainerDiv'); if (container) container.scrollIntoView(); const tab = document.querySelector('#monthlyChartTabs a[name="yearTab"][value="${targetYear}"]'); if (tab && !tab.closest('li')?.classList.contains('active')) tab.click(); const chk = document.getElementById('showChangeCheck'); if (chk && !chk.checked) chk.click(); })()`
    },
    { Action: "Wait", Timeout: 4000 }
  ]);

  const params = new URLSearchParams({
    token,
    url: targetUrl,
    super: "true",
    render: "true",
    playWithBrowser
  });

  const url = `https://api.scrape.do?${params.toString()}`;
  const maxAttempts = 2;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await fetchWithTimeout(url, timeoutMs, fetchFn);
      if (!res.ok) {
        const retryableStatus = res.status >= 500 || res.status === 429;
        const err = new Error(`Scrape.do Monthly Analysis API error: ${res.status}`);
        if (retryableStatus && attempt < maxAttempts) {
          lastError = err;
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
          continue;
        }
        throw err;
      }

      const html = await res.text();
      const parsed = extractMyfxbookMonthlyAnalysisMetric(html, {
        year: targetYear,
        month: targetMonth
      });
      return {
        ...parsed,
        capturedAt: new Date().toISOString()
      };
    } catch (err) {
      lastError = err;
      const statusMatch = String(err?.message || "").match(/Scrape\.do Monthly Analysis API error:\s*(\d+)/);
      const nonRetryableHttp = statusMatch && Number(statusMatch[1]) < 500 && Number(statusMatch[1]) !== 429;
      if (nonRetryableHttp || attempt >= maxAttempts) {
        return {
          available: false,
          reason: err?.message || "MONTHLY_ANALYSIS_FETCH_FAILED",
          targetYear,
          targetMonth,
          grossReturnPct: null
        };
      }
      if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }

  return {
    available: false,
    reason: lastError?.message || "MONTHLY_ANALYSIS_FETCH_FAILED",
    targetYear,
    targetMonth,
    grossReturnPct: null
  };
}

/** @deprecated Use getMyfxbookLive instead */
export const fetchMyfxbookHeadlines = getMyfxbookLive;
