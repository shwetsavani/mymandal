import { toMillis } from "./calendar";
import { computeFine, isFineCancelled, isFineEventValid } from "./fines";
import { isValidPaise, type Paise } from "./money";
import { audit, FinanceError, findMember, FUTURE_TOLERANCE_MS, requireReason } from "./operations";
import { isMemberClosed, newId, type FinancialState, type FineEvent, type RuleFine } from "./types";

const MAX_FINE_PAISE = 100_000_000; // ₹10,00,000

export const findFine = (state: FinancialState, fineId: string): RuleFine => {
    const fine = state.fines.find((f) => f.id === fineId);
    if (!fine) throw new FinanceError("fine_not_found", "Rule fine not found.");
    return fine;
};

const requireActiveFine = (state: FinancialState, fineId: string): RuleFine => {
    const fine = findFine(state, fineId);
    if (isFineCancelled(fine)) throw new FinanceError("fine_cancelled", "This fine was cancelled.");
    return fine;
};

const replaceFine = (state: FinancialState, fine: RuleFine): FinancialState => ({
    ...state,
    fines: state.fines.map((f) => (f.id === fine.id ? fine : f)),
});

const priorEvent = (state: FinancialState, idempotencyKey: string): { fine: RuleFine; event: FineEvent } | null => {
    for (const fine of state.fines) {
        const event = fine.events.find((e) => e.idempotencyKey && e.idempotencyKey === idempotencyKey);
        if (event) return { fine, event };
    }
    return null;
};

export type RuleFineInput = {
    idempotencyKey: string;
    memberId: string;
    reason: string;
    amountPaise: Paise;
    brokenAt: number;
};

export const addRuleFine = (state: FinancialState, input: RuleFineInput, now: number): { state: FinancialState; fine: RuleFine; duplicate: boolean } => {
    const prior = state.fines.find((f) => f.idempotencyKey && f.idempotencyKey === input.idempotencyKey);
    if (prior) return { state, fine: prior, duplicate: true };
    if (!input.idempotencyKey) throw new FinanceError("no_key", "Missing transaction identifier.");
    const reason = input.reason.trim();
    if (reason.length < 2) throw new FinanceError("reason_required", "Please enter which rule was broken.");
    if (!isValidPaise(input.amountPaise) || input.amountPaise <= 0 || input.amountPaise > MAX_FINE_PAISE) {
        throw new FinanceError("invalid_amount", "Enter a valid fine amount.");
    }
    if (!Number.isFinite(input.brokenAt) || input.brokenAt > now + FUTURE_TOLERANCE_MS) {
        throw new FinanceError("future_date", "The date the rule was broken cannot be in the future.");
    }
    const member = findMember(state, input.memberId);
    if (isMemberClosed(member)) throw new FinanceError("member_closed", "This membership is closed.");

    const nowIso = new Date(now).toISOString();
    const fine: RuleFine = {
        id: newId(),
        memberId: member.id,
        reason,
        amountPaise: input.amountPaise,
        brokenAt: new Date(input.brokenAt).toISOString(),
        createdAt: nowIso,
        updatedAt: nowIso,
        status: "active",
        idempotencyKey: input.idempotencyKey,
        events: [],
    };
    return {
        state: {
            ...state,
            fines: [...state.fines, fine],
            auditLog: [
                ...state.auditLog,
                audit({ action: "rule_fine_added", memberId: member.id, fineId: fine.id, reason, details: `Fine ${input.amountPaise}p for rule broken ${fine.brokenAt}` }, now),
            ],
        },
        fine,
        duplicate: false,
    };
};

export type FinePaymentInput = {
    idempotencyKey: string;
    fineId: string;
    amountPaise: Paise;
    receivedAt: number;
    note?: string;
};

/** Records money received against a fine. Validation is recomputed from the stored events. */
export const recordFinePayment = (
    state: FinancialState,
    input: FinePaymentInput,
    now: number
): { state: FinancialState; event: FineEvent; duplicate: boolean } => {
    const prior = priorEvent(state, input.idempotencyKey);
    if (prior) return { state, event: prior.event, duplicate: true };
    if (!input.idempotencyKey) throw new FinanceError("no_key", "Missing transaction identifier.");
    const fine = requireActiveFine(state, input.fineId);
    if (!isValidPaise(input.amountPaise) || input.amountPaise <= 0) {
        throw new FinanceError("invalid_amount", "Amount received must be more than zero.");
    }
    if (!Number.isFinite(input.receivedAt) || input.receivedAt > now + FUTURE_TOLERANCE_MS) {
        throw new FinanceError("future_date", "The received date cannot be in the future.");
    }
    if (input.receivedAt < toMillis(fine.brokenAt)) {
        throw new FinanceError("before_fine", "The received date is before the rule was broken.");
    }
    const atReceipt = computeFine(fine, input.receivedAt, state.settings);
    if (input.amountPaise > atReceipt.outstandingPaise) {
        throw new FinanceError("fine_exceeds", "Amount is more than the fine outstanding on that date.");
    }
    const asOf = Math.max(now, input.receivedAt);
    const before = computeFine(fine, asOf, state.settings);
    const nowIso = new Date(now).toISOString();
    const event: FineEvent = {
        id: newId(),
        type: "payment",
        amountPaise: input.amountPaise,
        at: new Date(input.receivedAt).toISOString(),
        createdAt: nowIso,
        status: "valid",
        note: input.note?.trim() || undefined,
        idempotencyKey: input.idempotencyKey,
    };
    const updated: RuleFine = { ...fine, events: [...fine.events, event], updatedAt: nowIso };
    const after = computeFine(updated, asOf, state.settings);
    if (after.issues.some((issue) => !before.issues.includes(issue))) {
        throw new FinanceError("inconsistent", "This payment would make a later payment or waiver larger than the balance. Check the date.");
    }
    const next = replaceFine(state, updated);
    return {
        state: {
            ...next,
            auditLog: [
                ...next.auditLog,
                audit({ action: "fine_payment_recorded", memberId: fine.memberId, fineId: fine.id, details: `Payment ${input.amountPaise}p received ${event.at}` }, now),
            ],
        },
        event,
        duplicate: false,
    };
};

export type FineWaiverInput = {
    idempotencyKey: string;
    fineId: string;
    amountPaise: Paise;
    reason: string;
};

/** Waives part or all of a fine's outstanding balance from now. Not a collection. */
export const waiveFine = (state: FinancialState, input: FineWaiverInput, now: number): { state: FinancialState; event: FineEvent; duplicate: boolean } => {
    const prior = priorEvent(state, input.idempotencyKey);
    if (prior) return { state, event: prior.event, duplicate: true };
    const why = requireReason(input.reason);
    const fine = requireActiveFine(state, input.fineId);
    if (!isValidPaise(input.amountPaise) || input.amountPaise <= 0) throw new FinanceError("invalid_amount", "Enter an amount to waive.");
    const current = computeFine(fine, now, state.settings);
    if (input.amountPaise > current.outstandingPaise) {
        throw new FinanceError("fine_exceeds", "Waiver is more than the fine outstanding.");
    }
    const nowIso = new Date(now).toISOString();
    const event: FineEvent = {
        id: newId(),
        type: "waiver",
        amountPaise: input.amountPaise,
        at: nowIso,
        createdAt: nowIso,
        status: "valid",
        note: why,
        idempotencyKey: input.idempotencyKey,
    };
    const next = replaceFine(state, { ...fine, events: [...fine.events, event], updatedAt: nowIso });
    return {
        state: {
            ...next,
            auditLog: [...next.auditLog, audit({ action: "fine_waived", memberId: fine.memberId, fineId: fine.id, reason: why, details: `Waived ${input.amountPaise}p` }, now)],
        },
        event,
        duplicate: false,
    };
};

/** Marks one fine payment or waiver as reversed. The record is kept for the audit trail. */
export const reverseFineEvent = (state: FinancialState, fineId: string, eventId: string, reason: string, now: number): FinancialState => {
    const why = requireReason(reason);
    const fine = requireActiveFine(state, fineId);
    const event = fine.events.find((e) => e.id === eventId);
    if (!event) throw new FinanceError("event_not_found", "Fine payment or waiver not found.");
    if (!isFineEventValid(event)) throw new FinanceError("already_reversed", "This entry is already reversed.");
    const nowIso = new Date(now).toISOString();
    const next = replaceFine(state, {
        ...fine,
        updatedAt: nowIso,
        events: fine.events.map((e) => (e.id === eventId ? { ...e, status: "reversed", reversedAt: nowIso, reversalReason: why } : e)),
    });
    return {
        ...next,
        auditLog: [
            ...next.auditLog,
            audit(
                { action: event.type === "payment" ? "fine_payment_reversed" : "fine_waiver_reversed", memberId: fine.memberId, fineId, reason: why, details: `Reversed ${event.amountPaise}p from ${event.at}` },
                now
            ),
        ],
    };
};

/** Cancels a fine entered by mistake. Payments must be reversed first so no received money disappears. */
export const cancelRuleFine = (state: FinancialState, fineId: string, reason: string, now: number): FinancialState => {
    const why = requireReason(reason);
    const fine = requireActiveFine(state, fineId);
    if (fine.events.some((e) => e.type === "payment" && isFineEventValid(e))) {
        throw new FinanceError("fine_has_payments", "Reverse this fine's payments before cancelling it.");
    }
    const nowIso = new Date(now).toISOString();
    const next = replaceFine(state, { ...fine, status: "cancelled", cancelledAt: nowIso, cancelReason: why, updatedAt: nowIso });
    return {
        ...next,
        auditLog: [...next.auditLog, audit({ action: "rule_fine_cancelled", memberId: fine.memberId, fineId, reason: why }, now)],
    };
};
