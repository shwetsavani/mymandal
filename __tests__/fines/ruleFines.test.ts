import { buildBackup, isDestructiveRestore, validateBackup } from "../../src/backup/backupFormat";
import { applyRestore } from "../../src/backup/restore";
import { sha256Hex } from "../../src/domain/checksum";
import { addRuleFine, cancelRuleFine, recordFinePayment, reverseFineEvent, waiveFine } from "../../src/domain/fineOperations";
import { computeFine, fineDueDate, sumFines } from "../../src/domain/fines";
import { checkMembershipClosure, closeMembership, deleteMemberPermanently, restoreDeletedMember } from "../../src/domain/operations";
import type { FinancialState, RuleFine } from "../../src/domain/types";
import { buildFineCsv } from "../../src/export/exportBuilders";
import { STRINGS } from "../../src/localization/strings";
import { submitFinePayment, submitRuleFine } from "../../src/services/financeService";
import { CURRENT_SCHEMA_VERSION, KEYS } from "../../src/storage/keys";
import { loadFinancialState } from "../../src/storage/repository";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { ist, member, state } from "../fixtures/builders";
import { resetStores } from "../helpers";

const NOW = ist(2026, 12, 20, 12);
let key = 0;
const nextKey = () => `fine-key-${++key}`;

const withFine = (brokenAt: number, amountRupees = 100, st: FinancialState = state({ members: [member("Deepo", 1000)] })) => {
    const result = addRuleFine(st, { idempotencyKey: nextKey(), memberId: "Deepo", reason: "Late for meeting", amountPaise: amountRupees * 100, brokenAt }, NOW);
    return { state: result.state, fine: result.fine };
};

const pay = (st: FinancialState, fine: RuleFine, rupees: number, at: number) =>
    recordFinePayment(st, { idempotencyKey: nextKey(), fineId: fine.id, amountPaise: rupees * 100, receivedAt: at }, NOW).state;

const fineOf = (st: FinancialState, id: string) => st.fines.find((f) => f.id === id)!;

describe("rule fine late charges", () => {
    it("charges ₹50 from the 16th on the installment penalty calendar while unpaid", () => {
        const { fine } = withFine(ist(2026, 11, 3));
        expect(fineDueDate(fine.brokenAt)).toBe(ist(2026, 11, 15));
        expect(computeFine(fine, ist(2026, 11, 15, 23, 59)).outstandingPaise).toBe(10_000);
        expect(computeFine(fine, ist(2026, 11, 16)).outstandingPaise).toBe(15_000);
        expect(computeFine(fine, ist(2026, 11, 21)).outstandingPaise).toBe(20_000);
        expect(computeFine(fine, ist(2026, 11, 26)).outstandingPaise).toBe(25_000);
        const dec1 = computeFine(fine, ist(2026, 12, 1));
        expect(dec1.outstandingPaise).toBe(30_000);
        expect(dec1.lateChargedPaise).toBe(20_000);
        expect(dec1.nextCharge).toEqual({ at: ist(2026, 12, 6), chargePaise: 5_000 });
        expect(dec1.status).toBe("unpaid");
    });

    it("moves the deadline to next month's 15th when the rule is broken after the 15th", () => {
        const { fine } = withFine(ist(2026, 11, 20));
        expect(fineDueDate(fine.brokenAt)).toBe(ist(2026, 12, 15));
        expect(computeFine(fine, ist(2026, 12, 15, 23)).outstandingPaise).toBe(10_000);
        expect(computeFine(fine, ist(2026, 12, 16)).outstandingPaise).toBe(15_000);
    });

    it("adds nothing once paid by the 15th", () => {
        const { state: st, fine } = withFine(ist(2026, 11, 3));
        const paid = pay(st, fine, 100, ist(2026, 11, 15, 18));
        const x = computeFine(fineOf(paid, fine.id), NOW);
        expect(x).toMatchObject({ status: "settled", outstandingPaise: 0, lateChargedPaise: 0, collectedPaise: 10_000, nextCharge: null });
    });

    it("keeps charging while any part, including late charges, is unpaid", () => {
        const { state: st, fine } = withFine(ist(2026, 11, 3));
        const paid = pay(st, fine, 100, ist(2026, 11, 17));
        const f = fineOf(paid, fine.id);
        expect(computeFine(f, ist(2026, 11, 20)).outstandingPaise).toBe(5_000);
        expect(computeFine(f, ist(2026, 11, 21)).outstandingPaise).toBe(10_000);
        expect(computeFine(f, ist(2026, 11, 21)).status).toBe("partial");
    });

    it("stops charging after a waiver clears the balance", () => {
        const { state: st, fine } = withFine(ist(2026, 12, 1));
        const waived = waiveFine(st, { idempotencyKey: nextKey(), fineId: fine.id, amountPaise: 10_000, reason: "Committee agreed" }, ist(2026, 12, 10)).state;
        const x = computeFine(fineOf(waived, fine.id), ist(2027, 1, 30));
        expect(x).toMatchObject({ outstandingPaise: 0, waivedPaise: 10_000, lateChargedPaise: 0, collectedPaise: 0, status: "settled" });
    });
});

describe("rule fine operations", () => {
    it("validates new fines and is idempotent", () => {
        const st = state({ members: [member("Deepo", 1000), member("Old", 500, { membershipStatus: "closed", isActive: false })] });
        const input = { idempotencyKey: "same", memberId: "Deepo", reason: "No uniform", amountPaise: 10_000, brokenAt: ist(2026, 12, 1) };
        const first = addRuleFine(st, input, NOW);
        const again = addRuleFine(first.state, input, NOW);
        expect(again.duplicate).toBe(true);
        expect(again.state.fines).toHaveLength(1);
        expect(first.state.auditLog.at(-1)?.action).toBe("rule_fine_added");
        expect(() => addRuleFine(st, { ...input, idempotencyKey: "a", brokenAt: NOW + 86_400_000 }, NOW)).toThrow(/future/);
        expect(() => addRuleFine(st, { ...input, idempotencyKey: "b", reason: " " }, NOW)).toThrow(/rule/);
        expect(() => addRuleFine(st, { ...input, idempotencyKey: "c", amountPaise: 0 }, NOW)).toThrow(/amount/);
        expect(() => addRuleFine(st, { ...input, idempotencyKey: "d", memberId: "Old" }, NOW)).toThrow(/closed/);
    });

    it("rejects payments above the balance on the received date or before the rule was broken", () => {
        const { state: st, fine } = withFine(ist(2026, 11, 3));
        expect(() => pay(st, fine, 150, ist(2026, 11, 10))).toThrow(/more than the fine outstanding/);
        expect(pay(st, fine, 150, ist(2026, 11, 17)).fines[0].events).toHaveLength(1);
        expect(() => pay(st, fine, 50, ist(2026, 11, 2))).toThrow(/before the rule was broken/);
    });

    it("rejects a backdated payment that would leave a later payment above the balance", () => {
        const { state: st, fine } = withFine(ist(2026, 11, 3));
        const later = pay(st, fine, 150, ist(2026, 11, 17));
        expect(() => pay(later, fineOf(later, fine.id), 100, ist(2026, 11, 10))).toThrow(/later payment/);
    });

    it("reversal brings back the balance and late charges; cancelling needs payments reversed first", () => {
        const { state: st, fine } = withFine(ist(2026, 11, 3));
        const paid = pay(st, fine, 100, ist(2026, 11, 10));
        expect(() => cancelRuleFine(paid, fine.id, "Entered by mistake", NOW)).toThrow(/Reverse/);
        const eventId = fineOf(paid, fine.id).events[0].id;
        const reversed = reverseFineEvent(paid, fine.id, eventId, "Wrong member", NOW);
        expect(computeFine(fineOf(reversed, fine.id), ist(2026, 11, 16)).outstandingPaise).toBe(15_000);
        const cancelled = cancelRuleFine(reversed, fine.id, "Entered by mistake", NOW);
        const x = computeFine(fineOf(cancelled, fine.id), NOW);
        expect(x).toMatchObject({ status: "cancelled", outstandingPaise: 0 });
        expect(sumFines([x]).count).toBe(0);
        expect(() => pay(cancelled, fineOf(cancelled, fine.id), 10, NOW)).toThrow(/cancelled/);
    });

    it("blocks membership closure while a fine is outstanding", () => {
        const { state: st, fine } = withFine(ist(2026, 12, 1), 100, state({ members: [member("Deepo", 1000, { obligationStartYear: 2027, obligationStartMonth: 1 })] }));
        const check = checkMembershipClosure(st, "Deepo", NOW);
        expect(check.canClose).toBe(false);
        expect(check.blockingFines.map((f) => f.fineId)).toEqual([fine.id]);
        expect(() => closeMembership(st, "Deepo", "Leaving the Mandal", NOW)).toThrow(/rule fines/);
        const paid = pay(st, fine, 100, ist(2026, 12, 10));
        expect(checkMembershipClosure(paid, "Deepo", NOW).blockingFines).toHaveLength(0);
    });

    it("permanent deletion removes the member's fines and undo brings them back", () => {
        const { state: st, fine } = withFine(ist(2026, 12, 1));
        const { state: deleted, removed } = deleteMemberPermanently(st, "Deepo", NOW);
        expect(deleted.fines).toHaveLength(0);
        expect(removed.fines?.map((f) => f.id)).toEqual([fine.id]);
        expect(restoreDeletedMember(deleted, removed, NOW).fines.map((f) => f.id)).toEqual([fine.id]);
    });
});

describe("rule fine storage, backup and export", () => {
    beforeEach(resetStores);

    it("persists fines in their own key without touching installment records", async () => {
        await AsyncStorage.setItem(KEYS.members, JSON.stringify([member("Deepo", 1000)]));
        const setItem = jest.spyOn(AsyncStorage, "setItem");
        const { fine } = await submitRuleFine({ idempotencyKey: "s1", memberId: "Deepo", reason: "Late", amountPaise: 10_000, brokenAt: ist(2026, 10, 3) });
        await submitFinePayment({ idempotencyKey: "s2", fineId: fine.id, amountPaise: 10_000, receivedAt: ist(2026, 10, 10) });
        const written = setItem.mock.calls.map(([k]) => k);
        expect(written).toContain(KEYS.fines);
        expect(written).not.toContain(KEYS.payments);
        expect(written).not.toContain(KEYS.obligations);
        const loaded = await loadFinancialState();
        expect(loaded.fines).toHaveLength(1);
        expect(computeFine(loaded.fines[0], Date.now()).status).toBe("settled");
    });

    it("backs up fines, still accepts version 1 backups without fines, and treats losing fines as destructive", async () => {
        const { state: st } = withFine(ist(2026, 12, 1));
        const backup = buildBackup({ state: st, setup: null, appVersion: "test", schemaVersion: CURRENT_SCHEMA_VERSION });
        expect(backup.formatVersion).toBe(2);
        expect(backup.counts.fines).toBe(1);
        expect(validateBackup(JSON.parse(JSON.stringify(backup))).ok).toBe(true);

        const { fines: _fines, ...v1Data } = backup.data;
        const v1 = { ...backup, formatVersion: 1, data: v1Data, checksum: sha256Hex(JSON.stringify(v1Data)) };
        expect(validateBackup(v1).ok).toBe(true);
        expect(isDestructiveRestore(st, v1.data)).toBe(true);

        await AsyncStorage.setItem(KEYS.members, JSON.stringify(st.members));
        await applyRestore(v1, { confirmedDestructive: true, reason: "test" });
        expect(JSON.parse((await AsyncStorage.getItem(KEYS.fines))!)).toEqual([]);

        await applyRestore(backup, { confirmedDestructive: false, reason: "test" });
        expect((await loadFinancialState()).fines).toHaveLength(1);
    });

    it("rejects a backup whose fine refers to a missing member", () => {
        const { state: st } = withFine(ist(2026, 12, 1));
        const bad = buildBackup({ state: { ...st, members: [] }, setup: null, appVersion: "t", schemaVersion: CURRENT_SCHEMA_VERSION });
        const result = validateBackup(bad);
        expect(result.ok).toBe(false);
        expect(result.errors.join(" ")).toMatch(/missing member/);
    });

    it("exports one row per fine with a total that skips cancelled fines", () => {
        let { state: st, fine } = withFine(ist(2026, 11, 3));
        st = pay(st, fine, 150, ist(2026, 11, 17));
        const second = withFine(ist(2026, 11, 5), 100, st);
        st = cancelRuleFine(second.state, second.fine.id, "Entered by mistake", NOW);
        const csv = buildFineCsv(st, { kind: "month", year: 2026, month: 11 }, NOW, STRINGS.English);
        const lines = csv.replace("\uFEFF", "").split("\r\n");
        expect(lines).toHaveLength(4);
        expect(lines[3]).toContain('"Total"');
        expect(lines[3]).toContain("100.00,50.00,150.00,0.00,0.00");
    });

    it("has the same fine strings in English and Gujarati", () => {
        const en = Object.keys(STRINGS.English.fines).sort();
        expect(Object.keys(STRINGS.Gujarati.fines).sort()).toEqual(en);
        for (const k of en) expect(String((STRINGS.Gujarati.fines as Record<string, unknown>)[k])).not.toBe("");
    });
});
