"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { useLanguage } from "../../../language-provider";

type Metric = "collected" | "principal-collected" | "interest-collected" | "status" | "closing-principal" | "expected-interest" | "funds-issued" | "unassigned";
type LoanRecord = {
  id: string; loan_number: number; borrower: string; management: string; principal: number | string; rate: number | string;
  start_date: string; payment_day: number; next_payment_date: string; interest_due_since: string | null;
  period_paid: number | string; period_interest_paid: number | string; period_interest_allocated: number | string;
  period_principal_paid: number | string; period_unallocated_interest: number | string;
  period_opening_principal: number | string; period_closing_principal: number | string;
  period_topups: number | string; period_topup_interest: number | string;
  latest_period_payment_date: string | null; latest_interest_payment_date: string | null;
  topup_history: { amount: number; topped_up_at: string }[];
};
type PaymentRecord = {
  id: string; loan_id: string; paid_at: string; amount: string | number; interest_amount: string | number;
  principal_amount: string | number; interest_month: string | null; method: string | null; note: string | null;
  loan_number: number; borrower: string;
};
type ReportLoan = LoanRecord & { dueDate: string; expected: number; status: string };

const money = (value: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);
const dateLabel = (value: string) => { const [year, month, day] = value.slice(0, 10).split("-"); return `${day}/${month}/${year.slice(-2)}`; };
const readableMonth = (value: string, locale: string) => new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(new Date(`${value}-01T00:00:00`));
const monthEnd = (month: string) => { const [year, number] = month.split("-").map(Number); return `${month}-${String(new Date(year, number, 0).getDate()).padStart(2, "0")}`; };
const dueInMonth = (month: string, day: number) => `${month}-${String(Math.min(day, Number(monthEnd(month).slice(-2)))).padStart(2, "0")}`;
const nextMonthlyDate = (value: string, preferredDay: number) => { const [year, month] = value.slice(0, 10).split("-").map(Number); const next = new Date(year, month, 1); return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(Math.min(preferredDay, new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate())).padStart(2, "0")}`; };
const localMonth = () => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`; };
const localToday = () => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`; };
const shiftMonth = (month: string, amount: number) => { const [year, number] = month.split("-").map(Number); const shifted = new Date(year, number - 1 + amount, 1); return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, "0")}`; };

const metricTitle: Record<Metric, string> = {
  collected: "Collected payments", "principal-collected": "Principal collected", "interest-collected": "Interest collected",
  status: "Monthly payment status", "closing-principal": "Closing principal", "expected-interest": "Expected interest",
  "funds-issued": "Funds issued", unassigned: "Interest due month not recorded",
};

export default function MonthlyReportDetailPage() {
  const params = useParams<{ month: string; metric: string }>();
  const { t, locale } = useLanguage();
  const routeMonth = params.month;
  const metric = (params.metric in metricTitle ? params.metric : "collected") as Metric;
  const [month, setMonth] = useState(routeMonth);
  const [loans, setLoans] = useState<LoanRecord[]>([]);
  const [payments, setPayments] = useState<PaymentRecord[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [monthOptions, setMonthOptions] = useState<string[]>([]);
  const [monthEdits, setMonthEdits] = useState<Record<string, string>>({});
  const [savingPayment, setSavingPayment] = useState("");
  const [saveMessage, setSaveMessage] = useState("");

  useEffect(() => { setMonth(routeMonth); }, [routeMonth]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const paymentRequest = fetch("/api/payments").then(async (response) => { const body = await response.json(); if (!response.ok) throw new Error(body.error || "Unable to load payments."); return body as PaymentRecord[]; });
    const loanRequest = month === "all" ? Promise.resolve([] as LoanRecord[]) : fetch(`/api/loans?month=${encodeURIComponent(month)}`).then(async (response) => { const body = await response.json(); if (!response.ok) throw new Error(body.error || "Unable to load loan report."); return body as LoanRecord[]; });
    Promise.all([paymentRequest, loanRequest]).then(([paymentRows, loanRows]) => {
      if (cancelled) return;
      setPayments(paymentRows); setLoans(loanRows);
      const monthKeys = [...paymentRows.map((payment) => payment.paid_at.slice(0, 7)), ...loanRows.map((loan) => loan.start_date.slice(0, 7)), localMonth()].filter((value) => /^\d{4}-\d{2}$/.test(value));
      const earliest = monthKeys.sort()[0] || localMonth();
      const [startYear, startMonth] = earliest.split("-").map(Number);
      const [endYear, endMonth] = localMonth().split("-").map(Number);
      const monthCount = Math.max(1, (endYear - startYear) * 12 + endMonth - startMonth + 1);
      setMonthOptions(Array.from({ length: monthCount }, (_, index) => shiftMonth(localMonth(), -index)));
      setError("");
    }).catch((reason: Error) => { if (!cancelled) setError(reason.message); }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [month]);

  const reportLoans = useMemo<ReportLoan[]>(() => {
    if (month === "all") return [];
    const reportDate = month === localMonth() ? localToday() : monthEnd(month);
    const dueDate = (day: number) => dueInMonth(month, day);
    return loans.filter((loan) => loan.start_date.slice(0, 10) <= reportDate).map((loan) => {
      const firstDue = nextMonthlyDate(loan.start_date, Number(loan.payment_day));
      const installmentDue = dueDate(Number(loan.payment_day));
      const newInMonth = loan.start_date.slice(0, 7) === month;
      const closing = Number(loan.period_closing_principal);
      const principalPaid = Number(loan.period_principal_paid);
      const interestExpected = firstDue <= installmentDue
        ? Math.round((Number(loan.period_opening_principal) * Number(loan.rate) / 100 + Number(loan.period_topup_interest)) * 100) / 100
        : 0;
      const interestAllocated = Number(loan.period_interest_allocated);
      const paidOff = closing <= 0 && principalPaid > 0;
      const dueThisMonth = firstDue <= installmentDue && installmentDue <= reportDate;
      const olderInterestDue = Boolean(loan.interest_due_since && loan.interest_due_since.slice(0, 10) < installmentDue);
      const status = paidOff ? "Paid off"
        : interestExpected > 0 && interestAllocated >= interestExpected - 0.005 ? "Paid this month"
        : interestExpected <= 0 && Number(loan.period_paid) > 0 ? "Paid this month"
        : interestAllocated > 0 ? "Partly paid"
        : dueThisMonth || olderInterestDue ? "Unpaid" : "Not due yet";
      return { ...loan, dueDate: firstDue > installmentDue ? firstDue : installmentDue, expected: interestExpected, status };
    }).filter((loan) => Number(loan.period_opening_principal) > 0 || Number(loan.period_closing_principal) > 0 || loan.start_date.slice(0, 7) === month || Number(loan.period_principal_paid) > 0);
  }, [loans, month]);

  const monthPayments = useMemo(() => payments.filter((payment) => month === "all" || payment.paid_at.slice(0, 7) === month), [payments, month]);
  const unassigned = useMemo(() => payments.filter((payment) => Number(payment.interest_amount) > 0 && !payment.interest_month && (month === "all" || payment.paid_at.slice(0, 7) === month)), [payments, month]);
  const reportTitle = month === "all" ? t("All months") : readableMonth(month, locale);
  const backHref = month === "all" ? "/" : `/?month=${month}`;
  const selectedPayments = metric === "unassigned" ? unassigned
    : metric === "principal-collected" ? monthPayments.filter((payment) => Number(payment.principal_amount) > 0)
    : metric === "interest-collected" ? monthPayments.filter((payment) => Number(payment.interest_amount) > 0)
    : monthPayments;
  const detailTitle = metricTitle[metric];

  async function assignPaymentMonth(payment: PaymentRecord) {
    const interestMonth = monthEdits[payment.id] || "";
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(interestMonth)) { setSaveMessage(t("Choose an interest month first.")); return; }
    setSavingPayment(payment.id); setSaveMessage("");
    try {
      const response = await fetch(`/api/loans/${payment.loan_id}/payments/${payment.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: Number(payment.amount), paidAt: payment.paid_at.slice(0, 10), interestMonth, method: payment.method || "", note: payment.note || "" }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "Unable to save the interest month.");
      const refresh = await fetch("/api/payments");
      const rows = await refresh.json();
      if (!refresh.ok) throw new Error(rows.error || "Saved, but could not refresh the payment list.");
      setPayments(rows); setMonthEdits((current) => { const next = { ...current }; delete next[payment.id]; return next; }); setSaveMessage(t("Interest due month saved."));
    } catch (reason) { setSaveMessage(reason instanceof Error ? reason.message : "Unable to save the interest month."); }
    finally { setSavingPayment(""); }
  }

  return <main className="route-page monthly-detail-page">
    <header className="route-header"><div><p className="eyebrow">{t("Monthly overview")}</p><h1>{t(detailTitle)}</h1><p>{month === "all" ? t("Review unassigned interest month records across all months.") : t("Detailed monthly figures for {month}.", { month: reportTitle })}</p></div></header>
    <div className="monthly-detail-toolbar"><Link className="text-button" href={backHref}>← {t("Back to overview")}</Link><label>{t("Report month")}<select value={month} onChange={(event) => { const next = event.target.value; setMonth(next); window.history.replaceState(null, "", `/reports/${next}/${metric}`); }}>{["collected", "principal-collected", "interest-collected", "unassigned"].includes(metric) && <option value="all">{t("All months")}</option>}{monthOptions.map((item) => <option key={item} value={item}>{readableMonth(item, locale)}</option>)}</select></label></div>
    {error && <p className="database-notice">{error}</p>}
    {loading ? <div className="route-empty">{t("Loading report…")}</div> : ["collected", "principal-collected", "interest-collected", "unassigned"].includes(metric) ? <>
      {metric === "collected" && <div className="report-detail-summary"><span>{t("Total received")}<strong>{money(monthPayments.reduce((sum, payment) => sum + Number(payment.amount), 0))}</strong></span><span>{t("Interest due month not recorded")}<strong>{money(unassigned.reduce((sum, payment) => sum + Number(payment.interest_amount), 0))} · {unassigned.length} {t("payments")}</strong></span><Link href="/reports/all/unassigned">{t("Review all months with missing interest month")} →</Link></div>}
      {metric === "principal-collected" && <div className="report-detail-summary"><span>{t("Principal collected")}<strong>{money(selectedPayments.reduce((sum, payment) => sum + Number(payment.principal_amount), 0))}</strong></span><span>{t("Payments with principal collected")}<strong>{selectedPayments.length}</strong></span></div>}
      {metric === "interest-collected" && <div className="report-detail-summary"><span>{t("Interest collected")}<strong>{money(selectedPayments.reduce((sum, payment) => sum + Number(payment.interest_amount), 0))}</strong></span><span>{t("Payments with interest collected")}<strong>{selectedPayments.length}</strong></span><span>{t("Interest due month not recorded")}<strong>{money(unassigned.reduce((sum, payment) => sum + Number(payment.interest_amount), 0))} · {unassigned.length} {t("payments")}</strong></span></div>}
      {metric === "unassigned" && <div className="report-warning">{t("These payments have an actual receipt date but no interest month. Confirm the month from your records before editing them.")}</div>}
      {saveMessage && <p className="database-notice" role="status">{saveMessage}</p>}
      <div className="data-card report-data-card"><div className="report-data-row report-data-head payments-detail-grid">{["Date", "Loan", "Borrower", "Amount", "Interest", "Principal", "Interest due month", "Method"].map((label) => <span key={label}>{t(label)}</span>)}</div>{selectedPayments.length ? selectedPayments.map((payment) => <div className="report-data-row payments-detail-grid" key={payment.id}><span>{dateLabel(payment.paid_at)}</span><strong>KJ-{String(payment.loan_number).padStart(4, "0")}</strong><span>{payment.borrower}</span><strong>{money(Number(payment.amount))}</strong><span>{money(Number(payment.interest_amount))}</span><span>{money(Number(payment.principal_amount))}</span><span className={Number(payment.interest_amount) > 0 && !payment.interest_month ? "missing-month-value" : ""}>{payment.interest_month ? readableMonth(payment.interest_month.slice(0, 7), locale) : Number(payment.interest_amount) > 0 ? <>{t("Not recorded")}{metric === "unassigned" && <span className="month-assignment-editor"><input aria-label={t("Interest due month")} type="month" value={monthEdits[payment.id] || ""} onChange={(event) => setMonthEdits((current) => ({ ...current, [payment.id]: event.target.value }))}/><button type="button" disabled={savingPayment === payment.id} onClick={() => assignPaymentMonth(payment)}>{t(savingPayment === payment.id ? "Saving…" : "Save month")}</button></span>}</> : "—"}</span><span>{payment.method ? t(payment.method) : "—"}</span></div>) : <div className="route-empty"><strong>{t("No matching payments")}</strong></div>}</div>
    </> : <div className="data-card report-data-card">
      {metric === "status" && <div className="report-data-row status-detail-grid report-data-head">{["Loan", "Borrower", "Status", "Due date", "Expected interest", "Interest assigned", "Received in month"].map((label) => <span key={label}>{t(label)}</span>)}</div>}
      {metric === "closing-principal" && <div className="report-data-row balance-detail-grid report-data-head">{["Loan", "Borrower", "Opening principal", "Principal collected", "Funds added", "Closing principal"].map((label) => <span key={label}>{t(label)}</span>)}</div>}
      {metric === "expected-interest" && <div className="report-data-row expected-detail-grid report-data-head">{["Loan", "Borrower", "Opening principal", "Monthly rate", "Top-up interest", "Expected interest"].map((label) => <span key={label}>{t(label)}</span>)}</div>}
      {metric === "funds-issued" && <div className="report-data-row funds-detail-grid report-data-head">{["Date", "Loan", "Borrower", "Activity", "Amount"].map((label) => <span key={label}>{t(label)}</span>)}</div>}
      {metric === "status" && (reportLoans.length ? reportLoans.map((loan) => <div key={loan.id} className="report-data-row status-detail-grid"><strong>KJ-{String(loan.loan_number).padStart(4, "0")}</strong><span>{loan.borrower}</span><span>{t(loan.status)}</span><span>{dateLabel(loan.dueDate)}</span><span>{money(loan.expected)}</span><span>{money(Number(loan.period_interest_allocated))}{Number(loan.period_unallocated_interest) > 0 && <small className="missing-month-value">+ {money(Number(loan.period_unallocated_interest))} {t("month missing")}</small>}</span><span>{money(Number(loan.period_paid))}</span></div>) : <div className="route-empty">{t("No loan activity in {month}", { month: reportTitle })}</div>)}
      {metric === "closing-principal" && reportLoans.map((loan) => <div key={loan.id} className="report-data-row balance-detail-grid"><strong>KJ-{String(loan.loan_number).padStart(4, "0")}</strong><span>{loan.borrower}</span><span>{money(Number(loan.period_opening_principal))}</span><span>{money(Number(loan.period_principal_paid))}</span><span>{money(Number(loan.period_topups))}{loan.start_date.slice(0, 7) === month ? ` + ${money(Number(loan.principal))}` : ""}</span><strong>{money(Number(loan.period_closing_principal))}</strong></div>)}
      {metric === "expected-interest" && reportLoans.map((loan) => <div key={loan.id} className="report-data-row expected-detail-grid"><strong>KJ-{String(loan.loan_number).padStart(4, "0")}</strong><span>{loan.borrower}</span><span>{money(Number(loan.period_opening_principal))}</span><span>{Number(loan.rate)}%</span><span>{money(Number(loan.period_topup_interest))}</span><strong>{money(loan.expected)}</strong></div>)}
      {metric === "funds-issued" && (() => { const entries = reportLoans.flatMap((loan) => [ ...(loan.start_date.slice(0, 7) === month ? [{ key: `${loan.id}-loan`, date: loan.start_date, activity: t("New loan"), amount: Number(loan.principal) }] : []), ...loan.topup_history.filter((topup) => topup.topped_up_at.slice(0, 7) === month).map((topup, index) => ({ key: `${loan.id}-topup-${index}`, date: topup.topped_up_at, activity: t("Added funds"), amount: topup.amount })) ]).sort((a, b) => a.date.localeCompare(b.date)); return entries.length ? entries.map((entry) => { const loan = reportLoans.find((row) => entry.key.startsWith(row.id))!; return <div key={entry.key} className="report-data-row funds-detail-grid"><span>{dateLabel(entry.date)}</span><strong>KJ-{String(loan.loan_number).padStart(4, "0")}</strong><span>{loan.borrower}</span><span>{entry.activity}</span><strong>{money(entry.amount)}</strong></div>; }) : <div className="route-empty">{t("No funds issued in {month}", { month: reportTitle })}</div>; })()}
    </div>}
  </main>;
}
