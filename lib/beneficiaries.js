export const MAX_BENEFICIARIES = 50;

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * Validates and normalizes an array of investor beneficiaries.
 * Supports 0 rows, 1 row, or multiple rows. Skips completely blank rows.
 */
export function normalizeBeneficiaries(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, beneficiaries: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: "Beneficiaries must be a list." };
  }
  if (raw.length > MAX_BENEFICIARIES) {
    return { ok: false, error: `A maximum of ${MAX_BENEFICIARIES} beneficiaries is allowed.` };
  }

  const beneficiaries = [];
  let totalSharePct = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!isPlainObject(entry)) {
      return { ok: false, error: `Beneficiary row ${i + 1} must be an object.` };
    }

    const name = String(entry.name ?? entry.full_name ?? entry.fullName ?? "").trim();
    const relationship = String(entry.relationship ?? entry.relation ?? "").trim();
    const rawShare = entry.share_pct ?? entry.sharePct ?? entry.percentage ?? entry.pct;
    const hasShare = rawShare !== "" && rawShare !== null && rawShare !== undefined;

    if (!name && !relationship && !hasShare) {
      continue;
    }

    if (!name) {
      return { ok: false, error: `Beneficiary row ${i + 1} requires a name.` };
    }
    if (name.length > 120) {
      return { ok: false, error: `Beneficiary row ${i + 1} name must be 120 characters or fewer.` };
    }
    if (relationship.length > 80) {
      return { ok: false, error: `Beneficiary row ${i + 1} relationship must be 80 characters or fewer.` };
    }

    let share_pct = null;
    if (hasShare) {
      const pct = Number(rawShare);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        return {
          ok: false,
          error: `Beneficiary row ${i + 1} share percentage must be greater than 0 and at most 100.`
        };
      }
      share_pct = Math.round(pct * 100) / 100;
      totalSharePct += share_pct;
      if (totalSharePct > 100.005) {
        return { ok: false, error: "Total beneficiary share percentage cannot exceed 100%." };
      }
    }

    beneficiaries.push({ name, relationship, share_pct });
  }

  return { ok: true, beneficiaries };
}

/**
 * Parses stored beneficiaries (JSONB array or JSON string) into clean normalized objects.
 * Never throws on malformed/legacy data.
 */
export function parseStoredBeneficiaries(raw) {
  let list = raw;
  if (typeof list === "string") {
    const trimmed = list.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];

  const out = [];
  for (const entry of list) {
    if (!isPlainObject(entry)) continue;
    const name = String(entry.name ?? entry.full_name ?? entry.fullName ?? "").trim();
    if (!name) continue;
    const relationship = String(entry.relationship ?? entry.relation ?? "").trim();
    const rawShare = entry.share_pct ?? entry.sharePct ?? entry.percentage ?? entry.pct;
    let share_pct = null;
    if (rawShare !== "" && rawShare !== null && rawShare !== undefined) {
      const pct = Number(rawShare);
      if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
        share_pct = Math.round(pct * 100) / 100;
      }
    }
    out.push({ name, relationship, share_pct });
  }
  return out;
}
