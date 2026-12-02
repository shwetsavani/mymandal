import {
    compareYearMonth,
    currentIstMonth,
    daysInMonth,
    DEFAULT_DUE_DAY,
    type PenaltySchedule,
    type YearMonth,
} from "./calendar";
import type { MandalSettings, MonthDueDay } from "./types";

/** Looks up a stored custom due day for a month, or null when the classic calendar applies. */
export const monthDueDayOverride = (settings: MandalSettings | null | undefined, ym: YearMonth): number | null => {
    const found = settings?.monthDueDays?.find((entry) => entry.year === ym.year && entry.month === ym.month);
    return found ? found.dueDay : null;
};

/** Effective due day number (custom or default 15). */
export const dueDayForMonth = (settings: MandalSettings | null | undefined, ym: YearMonth): number =>
    monthDueDayOverride(settings, ym) ?? DEFAULT_DUE_DAY;

/** Classic when no override; every-5-days when this month has a custom due day. */
export const monthPenaltySchedule = (settings: MandalSettings | null | undefined, ym: YearMonth): PenaltySchedule => {
    const dueDay = monthDueDayOverride(settings, ym);
    return dueDay === null ? { kind: "classic" } : { kind: "every5", dueDay };
};

export const isValidDueDay = (ym: YearMonth, dueDay: number): boolean =>
    Number.isInteger(dueDay) && dueDay >= 1 && dueDay <= daysInMonth(ym.year, ym.month);

/** Only the current India month may receive a new or changed due day. */
export const canEditMonthDueDay = (ym: YearMonth, now: number = Date.now()): boolean =>
    compareYearMonth(ym, currentIstMonth(now)) === 0;

export const upsertMonthDueDay = (settings: MandalSettings, entry: MonthDueDay): MandalSettings => {
    const rest = (settings.monthDueDays ?? []).filter((e) => !(e.year === entry.year && e.month === entry.month));
    return { ...settings, monthDueDays: [...rest, entry].sort((a, b) => a.year - b.year || a.month - b.month) };
};

export const clearMonthDueDay = (settings: MandalSettings, ym: YearMonth): MandalSettings => {
    const next = (settings.monthDueDays ?? []).filter((e) => !(e.year === ym.year && e.month === ym.month));
    return { ...settings, monthDueDays: next.length > 0 ? next : undefined };
};
