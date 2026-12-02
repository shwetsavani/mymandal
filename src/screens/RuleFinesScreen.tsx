import { useNavigation } from "@react-navigation/native";
import * as Crypto from "expo-crypto";
import React, { useMemo, useRef, useState } from "react";
import { Alert, Text, TouchableOpacity, View } from "react-native";

import { formatIstDate, formatIstDateTime, istParts, parseIstDateTime } from "../domain/calendar";
import { computeFine, DEFAULT_FINE_PAISE, FINE_LATE_CHARGE_PAISE, isFineEventValid, sumFines, type FineSummary } from "../domain/fines";
import { paiseToPlain, parseRupeeInput } from "../domain/money";
import { FinanceError } from "../domain/operations";
import { isMemberClosed, type FineEvent, type FinancialState, type RuleFine } from "../domain/types";
import { useStrings, type AppStrings } from "../localization/strings";
import type { Nav } from "../navigation/types";
import {
    submitFineCancellation,
    submitFineEventReversal,
    submitFinePayment,
    submitFineWaiver,
    submitRuleFine,
} from "../services/financeService";
import { Badge, Button, Card, Field, Loading, Note, Row, Screen, Sheet, colors } from "../ui/components";
import { money } from "../ui/selectors";
import { useFinance } from "../ui/useFinance";
import { DataErrorView } from "./DataErrorScreen";

type Action =
    | { kind: "add" }
    | { kind: "pay"; fine: RuleFine }
    | { kind: "waive"; fine: RuleFine }
    | { kind: "reverse"; fine: RuleFine; event: FineEvent }
    | { kind: "cancel"; fine: RuleFine };

const errorMessage = (e: unknown) => (e instanceof FinanceError || e instanceof Error ? e.message : String(e));
const plain = (paise: number) => (paise > 0 ? paiseToPlain(paise).replace(/\.00$/, "") : "");
const nowTimeText = () => {
    const p = istParts(Date.now());
    return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
};

const statusBadge = (s: AppStrings, x: FineSummary) =>
    x.status === "cancelled" ? (
        <Badge label={s.fines.cancelled} tone="muted" />
    ) : (
        <Badge
            label={s.status[x.status]}
            tone={x.status === "settled" ? "success" : x.status === "unpaid" ? "danger" : "warning"}
        />
    );

export default function RuleFinesScreen() {
    const s = useStrings();
    const navigation = useNavigation<Nav>();
    const { state, asOf, error, reload } = useFinance();
    const [action, setAction] = useState<Action | null>(null);
    const [expanded, setExpanded] = useState<string | null>(null);

    const data = useMemo(() => {
        if (!state) return null;
        const names = new Map(state.members.map((m) => [m.id, m.name]));
        const items = state.fines.map((fine) => ({
            fine,
            summary: computeFine(fine, asOf, state.settings),
            name: names.get(fine.memberId) ?? fine.memberId,
        }));
        const open = items
            .filter((x) => x.summary.outstandingPaise > 0 || x.summary.status === "needs_review")
            .sort((a, b) => a.summary.dueDate - b.summary.dueDate || a.name.localeCompare(b.name));
        const closed = items
            .filter((x) => !open.includes(x))
            .sort((a, b) => Date.parse(b.fine.brokenAt) - Date.parse(a.fine.brokenAt));
        return { open, closed, totals: sumFines(items.map((x) => x.summary)) };
    }, [state, asOf]);

    if (error) return <DataErrorView error={error} onRetry={reload} />;
    if (!state || !data) return <Loading />;
    const canAdd = state.members.some((m) => !isMemberClosed(m));

    const renderFine = ({ fine, summary, name }: { fine: RuleFine; summary: FineSummary; name: string }) => {
        const open = expanded === fine.id;
        const cancelled = summary.status === "cancelled";
        const hasValidPayment = fine.events.some((e) => e.type === "payment" && isFineEventValid(e));
        const history = [
            ...fine.events.map((e) => ({ at: Date.parse(e.at), event: e as FineEvent | null })),
            ...summary.lateCharges.map((at) => ({ at, event: null })),
        ].sort((a, b) => b.at - a.at);
        return (
            <Card key={fine.id}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <Text style={{ fontSize: 17, fontWeight: "700", color: colors.text, flex: 1 }}>{name}</Text>
                    {statusBadge(s, summary)}
                </View>
                <Text style={{ fontSize: 15, color: colors.text }}>{fine.reason}</Text>
                <Row label={s.fines.brokenOn} value={formatIstDate(fine.brokenAt)} />
                {!cancelled ? <Note>{s.fines.dueBy(formatIstDate(summary.dueDate))}</Note> : <Note>{fine.cancelReason}</Note>}
                <Row label={s.fines.fine} value={money(summary.finePaise)} />
                {!cancelled ? (
                    <>
                        <Row label={s.fines.lateCharges} value={money(summary.lateChargedPaise)} tone={summary.lateChargedPaise > 0 ? "danger" : undefined} />
                        <Row label={s.fines.collected} value={money(summary.collectedPaise)} tone="success" />
                        {summary.waivedPaise > 0 ? <Row label={s.fines.waived} value={money(summary.waivedPaise)} /> : null}
                        <Row label={s.fines.outstanding} value={money(summary.outstandingPaise)} strong tone={summary.outstandingPaise > 0 ? "danger" : "success"} />
                    </>
                ) : null}
                {summary.nextCharge ? (
                    <Note tone="warning">{s.fines.nextCharge(money(summary.nextCharge.chargePaise), formatIstDate(summary.nextCharge.at))}</Note>
                ) : null}
                {summary.issues.length > 0 ? <Note tone="danger">{summary.issues.join("\n")}</Note> : null}

                {!cancelled && summary.outstandingPaise > 0 ? (
                    <View style={{ flexDirection: "row", gap: 8 }}>
                        <View style={{ flex: 1 }}>
                            <Button size="small" label={s.fines.recordPayment} onPress={() => setAction({ kind: "pay", fine })} />
                        </View>
                        <View style={{ flex: 1 }}>
                            <Button size="small" variant="secondary" label={s.fines.waive} onPress={() => setAction({ kind: "waive", fine })} />
                        </View>
                    </View>
                ) : null}

                {history.length > 0 ? (
                    <TouchableOpacity onPress={() => setExpanded(open ? null : fine.id)}>
                        <Text style={{ color: colors.primary, fontWeight: "600", paddingVertical: 4 }}>
                            {s.fines.history} {open ? "▲" : "▼"}
                        </Text>
                    </TouchableOpacity>
                ) : null}
                {open
                    ? history.map(({ at, event }, i) =>
                          event ? (
                              <View key={event.id} style={{ borderTopWidth: 1, borderTopColor: "#EAECF0", paddingTop: 6, opacity: isFineEventValid(event) ? 1 : 0.6 }}>
                                  <Row
                                      label={`${event.type === "payment" ? s.fines.payment : s.fines.waiver} · ${formatIstDateTime(event.at)}`}
                                      value={money(event.amountPaise)}
                                      tone={event.type === "payment" ? "success" : undefined}
                                  />
                                  {event.note ? <Note>{event.note}</Note> : null}
                                  {isFineEventValid(event) ? (
                                      !cancelled ? (
                                          <Button size="small" variant="secondary" label={s.memberMonth.reverse} onPress={() => setAction({ kind: "reverse", fine, event })} />
                                      ) : null
                                  ) : (
                                      <Note>{`${s.memberMonth.reversedOn(formatIstDateTime(event.reversedAt ?? event.at))}: ${event.reversalReason ?? ""}`}</Note>
                                  )}
                              </View>
                          ) : (
                              <Row key={`late-${i}`} label={`${s.fines.lateCharge} · ${formatIstDate(at)}`} value={`+${money(FINE_LATE_CHARGE_PAISE)}`} tone="danger" />
                          )
                      )
                    : null}

                {!cancelled && !hasValidPayment ? (
                    <Button size="small" variant="danger" label={s.fines.cancel} onPress={() => setAction({ kind: "cancel", fine })} />
                ) : null}
            </Card>
        );
    };

    const sectionTitle = { fontSize: 16, fontWeight: "700" as const, color: colors.muted, marginTop: 8 };

    return (
        <Screen
            title={s.fines.title}
            onBack={() => navigation.goBack()}
            right={canAdd ? <Button size="small" label={s.fines.add} onPress={() => setAction({ kind: "add" })} /> : undefined}
        >
            <Card>
                <Note>{s.fines.rulesNote}</Note>
                <Note>{s.common.asOf(formatIstDateTime(asOf))}</Note>
                <Row label={s.fines.fine} value={money(data.totals.finePaise)} />
                <Row label={s.fines.lateCharges} value={money(data.totals.lateChargedPaise)} />
                <Row label={s.fines.collected} value={money(data.totals.collectedPaise)} tone="success" />
                {data.totals.waivedPaise > 0 ? <Row label={s.fines.waived} value={money(data.totals.waivedPaise)} /> : null}
                <Row label={s.fines.outstanding} value={money(data.totals.outstandingPaise)} strong tone={data.totals.outstandingPaise > 0 ? "danger" : "success"} />
            </Card>

            {data.open.length === 0 && data.closed.length === 0 ? <Note>{s.fines.none}</Note> : null}
            {data.open.length > 0 ? <Text style={sectionTitle}>{s.fines.openFines}</Text> : null}
            {data.open.map(renderFine)}
            {data.closed.length > 0 ? <Text style={sectionTitle}>{s.fines.closedFines}</Text> : null}
            {data.closed.map(renderFine)}

            {action ? <FineSheet s={s} action={action} state={state} asOf={asOf} onClose={() => setAction(null)} /> : null}
        </Screen>
    );
}

function FineSheet(props: { s: AppStrings; action: Action; state: FinancialState; asOf: number; onClose: () => void }) {
    const { s, action } = props;
    const idempotencyKey = useRef(Crypto.randomUUID()).current;
    const [busy, setBusy] = useState(false);
    const [memberId, setMemberId] = useState<string | null>(null);
    const [rule, setRule] = useState("");
    const [dateText, setDateText] = useState(() => formatIstDate(Date.now()));
    const [timeText, setTimeText] = useState(nowTimeText);
    const [amount, setAmount] = useState(() => {
        if (action.kind === "add") return plain(DEFAULT_FINE_PAISE);
        if (action.kind === "pay" || action.kind === "waive") return plain(computeFine(action.fine, props.asOf, props.state.settings).outstandingPaise);
        return "";
    });
    const [reason, setReason] = useState("");
    const [note, setNote] = useState("");

    const run = async (task: () => Promise<unknown>, done?: string) => {
        if (busy) return;
        setBusy(true);
        try {
            const result = await task();
            if (result && typeof result === "object" && "duplicate" in result && (result as { duplicate: boolean }).duplicate) {
                Alert.alert(s.memberMonth.saved, s.fines.duplicate);
            } else if (done) {
                Alert.alert(done);
            }
            props.onClose();
        } catch (e) {
            Alert.alert(s.common.error, errorMessage(e));
        } finally {
            setBusy(false);
        }
    };

    const reasonField = <Field label={s.common.reason} value={reason} onChangeText={setReason} placeholder={s.common.reasonPlaceholder} />;

    if (action.kind === "add") {
        const members = props.state.members.filter((m) => !isMemberClosed(m)).sort((a, b) => a.name.localeCompare(b.name));
        const submit = () => {
            if (!memberId) return Alert.alert(s.common.error, s.fines.selectMember);
            const brokenAt = parseIstDateTime(dateText, "00:00");
            if (brokenAt === null) return Alert.alert(s.common.error, s.fines.invalidDate);
            const amountPaise = parseRupeeInput(amount);
            if (amountPaise === null || amountPaise <= 0) return Alert.alert(s.common.error, s.memberMonth.invalidAmount);
            void run(() => submitRuleFine({ idempotencyKey, memberId, reason: rule, amountPaise, brokenAt }), s.fines.added);
        };
        return (
            <Sheet visible title={s.fines.addTitle} onClose={props.onClose}>
                <Text style={{ fontSize: 14, fontWeight: "600", color: colors.text }}>{s.fines.member}</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    {members.map((m) => (
                        <Button key={m.id} size="small" variant={memberId === m.id ? "primary" : "secondary"} label={m.name} onPress={() => setMemberId(m.id)} />
                    ))}
                </View>
                <Field label={s.fines.rule} value={rule} onChangeText={setRule} placeholder={s.fines.rulePlaceholder} />
                <Field label={s.fines.amount} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
                <Field label={s.fines.brokenDate} value={dateText} onChangeText={setDateText} keyboardType="numbers-and-punctuation" />
                <Note>{s.fines.rulesNote}</Note>
                <Button label={s.common.save} onPress={submit} busy={busy} />
            </Sheet>
        );
    }

    if (action.kind === "pay") {
        const receivedAt = parseIstDateTime(dateText, timeText);
        const atDate = receivedAt !== null ? computeFine(action.fine, receivedAt, props.state.settings) : null;
        const submit = () => {
            if (receivedAt === null) return Alert.alert(s.common.error, s.memberMonth.invalidDate);
            const amountPaise = parseRupeeInput(amount);
            if (amountPaise === null || amountPaise <= 0) return Alert.alert(s.common.error, s.memberMonth.invalidAmount);
            void run(() => submitFinePayment({ idempotencyKey, fineId: action.fine.id, amountPaise, receivedAt, note }));
        };
        return (
            <Sheet visible title={`${s.fines.recordPayment} · ${action.fine.reason}`} onClose={props.onClose}>
                <View style={{ flexDirection: "row", gap: 8 }}>
                    <View style={{ flex: 3 }}>
                        <Field label={s.memberMonth.receivedDate} value={dateText} onChangeText={setDateText} keyboardType="numbers-and-punctuation" />
                    </View>
                    <View style={{ flex: 2 }}>
                        <Field label={s.memberMonth.receivedTime} value={timeText} onChangeText={setTimeText} keyboardType="numbers-and-punctuation" />
                    </View>
                </View>
                {atDate ? (
                    <Card>
                        <Row label={s.fines.fine} value={money(atDate.finePaise)} />
                        <Row label={s.fines.lateCharges} value={money(atDate.lateChargedPaise)} />
                        <Row label={s.fines.outstandingAtDate} value={money(atDate.outstandingPaise)} strong />
                    </Card>
                ) : (
                    <Note tone="danger">{s.memberMonth.invalidDate}</Note>
                )}
                <Field label={s.memberMonth.amountReceived} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
                <Field label={s.memberMonth.note} value={note} onChangeText={setNote} />
                <Button label={s.memberMonth.confirmPayment} onPress={submit} busy={busy} disabled={!atDate} />
            </Sheet>
        );
    }

    if (action.kind === "waive") {
        const current = computeFine(action.fine, props.asOf, props.state.settings);
        const submit = () => {
            const amountPaise = parseRupeeInput(amount);
            if (amountPaise === null || amountPaise <= 0) return Alert.alert(s.common.error, s.memberMonth.invalidAmount);
            void run(() => submitFineWaiver({ idempotencyKey, fineId: action.fine.id, amountPaise, reason }));
        };
        return (
            <Sheet visible title={`${s.fines.waive} · ${action.fine.reason}`} onClose={props.onClose}>
                <Note tone="warning">{s.memberMonth.waiverNote}</Note>
                <Row label={s.fines.outstanding} value={money(current.outstandingPaise)} strong />
                <Field label={s.fines.waived} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
                {reasonField}
                <Button label={s.common.confirm} onPress={submit} busy={busy} />
            </Sheet>
        );
    }

    if (action.kind === "reverse") {
        return (
            <Sheet visible title={`${s.memberMonth.reverse} ${money(action.event.amountPaise)}`} onClose={props.onClose}>
                <Note>{formatIstDateTime(action.event.at)}</Note>
                {reasonField}
                <Button
                    variant="danger"
                    label={s.memberMonth.reverse}
                    onPress={() => void run(() => submitFineEventReversal(action.fine.id, action.event.id, reason))}
                    busy={busy}
                />
            </Sheet>
        );
    }

    return (
        <Sheet visible title={`${s.fines.cancel} · ${action.fine.reason}`} onClose={props.onClose}>
            <Note tone="warning">{s.fines.cancelNote}</Note>
            {reasonField}
            <Button variant="danger" label={s.fines.cancel} onPress={() => void run(() => submitFineCancellation(action.fine.id, reason))} busy={busy} />
        </Sheet>
    );
}
