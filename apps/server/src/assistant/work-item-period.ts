// P0-005: period boundaries in Asia/Shanghai (week starts Monday), left-closed right-open UTC
// intervals plus local date labels. Pure: no DB, no machine timezone, no updated_at guessing.

export type PeriodName = "today" | "week" | "lastWeek" | "month" | "custom";

export interface PeriodBounds {
  period: PeriodName;
  /** UTC ISO instants; interval is [fromUtc, toUtc). */
  fromUtc: string;
  toUtc: string;
  /** Local (Asia/Shanghai) date labels, inclusive of both ends. */
  fromLabel: string;
  toLabel: string;
}

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000; // no DST in the P0 window; fixed offset per the task boundary.

function shanghaiDateParts(epochMs: number): { y: number; m: number; d: number } {
  const local = new Date(epochMs + SHANGHAI_OFFSET_MS);
  return { y: local.getUTCFullYear(), m: local.getUTCMonth() + 1, d: local.getUTCDate() };
}

/** UTC epoch ms of the Shanghai midnight that starts the local date (y, m, d). */
function shanghaiMidnightUtc(y: number, m: number, d: number): number {
  return Date.UTC(y, m - 1, d) - SHANGHAI_OFFSET_MS;
}

function formatDate(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function isDateLabel(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
}

function parseDateLabel(value: string): { y: number; m: number; d: number } {
  const [y, m, d] = value.split("-").map(Number);
  return { y: y!, m: m!, d: d! };
}

/** Day of week (0=Sunday..6=Saturday) for a Shanghai local date. */
function dayOfWeek(y: number, m: number, d: number): number {
  // Date.UTC weekday is independent of the offset; Monday=1.
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function shiftDays(y: number, m: number, d: number, days: number): { y: number; m: number; d: number } {
  const shifted = new Date(Date.UTC(y, m - 1, d));
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() };
}

/**
 * Compute period bounds for an instant (epoch ms or ISO string). The instant is always
 * interpreted in Asia/Shanghai, never in the machine timezone.
 */
export function computePeriodBounds(input: {
  period: PeriodName;
  at?: number | string;
  from?: string;
  to?: string;
}): PeriodBounds {
  const { period } = input;
  if (period === "custom") {
    if (!input.from || !input.to) throw new Error("custom period requires from and to (YYYY-MM-DD, inclusive).");
    if (!isDateLabel(input.from) || !isDateLabel(input.to)) {
      throw new Error("custom period dates must be YYYY-MM-DD.");
    }
    const f = parseDateLabel(input.from);
    const t = parseDateLabel(input.to);
    if (Date.UTC(f.y, f.m - 1, f.d) > Date.UTC(t.y, t.m - 1, t.d)) {
      throw new Error("custom period from must not be after to.");
    }
    return {
      period,
      fromUtc: new Date(shanghaiMidnightUtc(f.y, f.m, f.d)).toISOString(),
      toUtc: new Date(shanghaiMidnightUtc(t.y, t.m, t.d + 1)).toISOString(),
      fromLabel: input.from,
      toLabel: input.to,
    };
  }

  const atMs = input.at === undefined ? Date.now() : typeof input.at === "string" ? Date.parse(input.at) : input.at;
  if (Number.isNaN(atMs)) throw new Error("period instant is not a valid date.");
  const today = shanghaiDateParts(atMs);
  const todayLabel = formatDate(today.y, today.m, today.d);

  if (period === "today") {
    const from = shanghaiMidnightUtc(today.y, today.m, today.d);
    return { period, fromUtc: new Date(from).toISOString(), toUtc: new Date(from + 86400000).toISOString(), fromLabel: todayLabel, toLabel: todayLabel };
  }

  if (period === "month") {
    const firstOfMonth = { y: today.y, m: today.m, d: 1 };
    const nextMonth = today.m === 12 ? { y: today.y + 1, m: 1, d: 1 } : { y: today.y, m: today.m + 1, d: 1 };
    const from = shanghaiMidnightUtc(firstOfMonth.y, firstOfMonth.m, firstOfMonth.d);
    const to = shanghaiMidnightUtc(nextMonth.y, nextMonth.m, nextMonth.d);
    return {
      period, fromUtc: new Date(from).toISOString(), toUtc: new Date(to).toISOString(),
      fromLabel: formatDate(firstOfMonth.y, firstOfMonth.m, firstOfMonth.d),
      toLabel: todayLabel,
    };
  }

  // week / lastWeek: Monday-start weeks.
  const dow = dayOfWeek(today.y, today.m, today.d);
  const mondayOffset = dow === 0 ? -6 : 1 - dow;
  const thisMonday = shiftDays(today.y, today.m, today.d, mondayOffset);
  const weekStart = period === "week" ? thisMonday : shiftDays(thisMonday.y, thisMonday.m, thisMonday.d, -7);
  const from = shanghaiMidnightUtc(weekStart.y, weekStart.m, weekStart.d);
  const to = from + 7 * 86400000;
  const weekEnd = shiftDays(weekStart.y, weekStart.m, weekStart.d, 6);
  return {
    period, fromUtc: new Date(from).toISOString(), toUtc: new Date(to).toISOString(),
    fromLabel: formatDate(weekStart.y, weekStart.m, weekStart.d),
    toLabel: formatDate(weekEnd.y, weekEnd.m, weekEnd.d),
  };
}

/** True when the UTC instant falls inside [fromUtc, toUtc). */
export function isInPeriod(atUtc: string | number, bounds: Pick<PeriodBounds, "fromUtc" | "toUtc">): boolean {
  const ms = typeof atUtc === "string" ? Date.parse(atUtc) : atUtc;
  return ms >= Date.parse(bounds.fromUtc) && ms < Date.parse(bounds.toUtc);
}
