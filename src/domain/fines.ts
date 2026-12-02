import {
    addMonths,
    installmentDueInstant,
    istParts,
    nextPenaltyBoundary,
    penaltyBoundaries,
    toMillis,
    type YearMonth,
} from "./calendar";
import { dueDayForMonth, monthPenaltySchedule } from "./dueDays";
import type { Paise } from "./money";
import type { FineEvent, MandalSettings, RuleFine } from "./types";

/**
 * Rule fines.
 *
 * A fine must be paid by the installment due day of the month the rule was
 * broken (or the next month's due day when it was broken after that day's
 * due day). Default due day is the 15th. While any part is unpaid, a late
 * charge is added on the same schedule as that month's installment penalties.
 * Nothing accrued is stored; every figure is recomputed from the fine and its
 * events.
 */

export const DEFAULT_FINE_PAISE = 10_000; // ₹100
export const FINE_LATE_CHARGE_PAISE = 5_000; // ₹50
/** @deprecated Use dueDayForMonth(settings, ym); kept for older call sites/tests. */
export const FINE_DUE_DAY = 15;

export type FineStatus = "unpaid" | "partial" | "settled" | "cancelled" | "needs_review";

export type FineSummary = {
    fineId: string;
    memberId: string;
    asOf: number;
    finePaise: Paise;
    lateChargedPaise: Paise;
    /** Instants at which a late charge was added, up to asOf. */
    lateCharges: number[];
    collectedPaise: Paise;
    waivedPaise: Paise;
    outstandingPaise: Paise;
    excessPaise: Paise;
    /** 00:00 India time on the due day; the fine can be paid without a late charge through that day. */
    dueDate: number;
    nextCharge: { at: number; chargePaise: Paise } | null;
    status: FineStatus;
    issues: string[];
};

export const isFineCancelled = (fine: RuleFine): boolean => fine.status === "cancelled";
export const isFineEventValid = (event: FineEvent): boolean => event.status !== "reversed";

/**
 * The month whose due day is the payment deadline. Uses that month's custom
 * installment due day when set; otherwise the 15th.
 */
export const fineDeadlineMonth = (brokenAt: string | number, settings?: MandalSettings | null): YearMonth => {
    const p = istParts(brokenAt);
    const month = { year: p.year, month: p.month };
    const dueDay = dueDayForMonth(settings, month);
    return p.day <= dueDay ? month : addMonths(month, 1);
};

export const fineDueDate = (brokenAt: string | number, settings?: MandalSettings | null): number => {
    const ym = fineDeadlineMonth(brokenAt, settings);
    return installmentDueInstant(ym, monthPenaltySchedule(settings, ym));
};

export const computeFine = (fine: RuleFine, asOf: number, settings?: MandalSettings | null): FineSummary => {
    const deadline = fineDeadlineMonth(fine.brokenAt, settings);
    const schedule = monthPenaltySchedule(settings, deadline);
    const base = {
        fineId: fine.id,
        memberId: fine.memberId,
        asOf,
        finePaise: fine.amountPaise,
        dueDate: fineDueDate(fine.brokenAt, settings),
    };
    if (isFineCancelled(fine)) {
        return {
            ...base,
            lateChargedPaise: 0,
            lateCharges: [],
            collectedPaise: 0,
            waivedPaise: 0,
            outstandingPaise: 0,
            excessPaise: 0,
            nextCharge: null,
            status: "cancelled",
            issues: [],
        };
    }

    const events = fine.events
        .filter(isFineEventValid)
        .map((event) => ({ event, at: toMillis(event.at), order: Date.parse(event.createdAt) || 0 }))
        .filter((e) => e.at <= asOf)
        .sort((a, b) => a.at - b.at || a.order - b.order);
    const boundaries = penaltyBoundaries(deadline, asOf, schedule);
    let boundaryIndex = 0;

    let balance = fine.amountPaise;
    let late = 0;
    let collected = 0;
    let waived = 0;
    let excess = 0;
    const lateCharges: number[] = [];
    const issues: string[] = [];

    const applyBoundariesUpTo = (instant: number) => {
        while (boundaryIndex < boundaries.length && boundaries[boundaryIndex] <= instant) {
            const at = boundaries[boundaryIndex];
            boundaryIndex += 1;
            if (balance > 0) {
                balance += FINE_LATE_CHARGE_PAISE;
                late += FINE_LATE_CHARGE_PAISE;
                lateCharges.push(at);
            }
        }
    };

    for (const { event, at } of events) {
        applyBoundariesUpTo(at);
        const applied = Math.min(event.amountPaise, balance);
        if (applied < event.amountPaise) {
            if (event.type === "payment") excess += event.amountPaise - applied;
            issues.push(`Fine ${event.type} ${event.id} is more than the balance outstanding on its date.`);
        }
        balance -= applied;
        if (event.type === "payment") collected += applied;
        else waived += applied;
    }
    applyBoundariesUpTo(asOf);

    let status: FineStatus;
    if (issues.length > 0) status = "needs_review";
    else if (balance === 0) status = "settled";
    else if (collected + waived > 0) status = "partial";
    else status = "unpaid";

    let nextCharge: FineSummary["nextCharge"] = null;
    if (balance > 0) {
        const at = nextPenaltyBoundary(deadline, asOf, schedule);
        if (at !== null) nextCharge = { at, chargePaise: FINE_LATE_CHARGE_PAISE };
    }

    return {
        ...base,
        lateChargedPaise: late,
        lateCharges,
        collectedPaise: collected,
        waivedPaise: waived,
        outstandingPaise: balance,
        excessPaise: excess,
        nextCharge,
        status,
        issues,
    };
};

export type FineTotals = {
    count: number;
    finePaise: Paise;
    lateChargedPaise: Paise;
    collectedPaise: Paise;
    waivedPaise: Paise;
    outstandingPaise: Paise;
    unpaidCount: number;
};

/** Adds fine summaries; cancelled fines count towards nothing. */
export const sumFines = (summaries: FineSummary[]): FineTotals => {
    const t: FineTotals = { count: 0, finePaise: 0, lateChargedPaise: 0, collectedPaise: 0, waivedPaise: 0, outstandingPaise: 0, unpaidCount: 0 };
    for (const x of summaries) {
        if (x.status === "cancelled") continue;
        t.count += 1;
        t.finePaise += x.finePaise;
        t.lateChargedPaise += x.lateChargedPaise;
        t.collectedPaise += x.collectedPaise;
        t.waivedPaise += x.waivedPaise;
        t.outstandingPaise += x.outstandingPaise;
        if (x.outstandingPaise > 0) t.unpaidCount += 1;
    }
    return t;
};

export const summarizeFines = (fines: RuleFine[], asOf: number, settings?: MandalSettings | null): FineSummary[] =>
    fines.map((fine) => computeFine(fine, asOf, settings));
