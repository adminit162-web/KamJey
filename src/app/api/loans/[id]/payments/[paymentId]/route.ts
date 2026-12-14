import { NextRequest, NextResponse } from "next/server";
import { allocatePayment } from "@/lib/payment-allocation";
import { cambodiaToday } from "@/lib/dates";
import { LoanLedgerEvent, rebuildLoanLedger } from "@/lib/loan-ledger-rebuild";
import { db } from "@/lib/db";

const validId = (value: string) => /^[0-9a-f-]{36}$/i.test(value);
const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
const cents = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
type Context = { params: Promise<{ id: string; paymentId: string }> };
type PaymentRow = {
  id: string; amount: string | number; interest_amount: string | number; principal_amount: string | number;
  paid_at: string; created_at: string; split_adjusted: boolean; early_interest_amount: string | number;
  interest_adjustment_delta: string | number;
};
type TopupRow = { amount: string | number; partial_interest: string | number; topped_up_at: string; created_at: string };

function paymentEvents(payments: PaymentRow[], topups: TopupRow[]): LoanLedgerEvent[] {
  return [
    ...payments.map((payment) => ({
      kind: "payment" as const,
      date: payment.paid_at,
      createdAt: payment.created_at,
      amount: Number(payment.amount),
      interestAmount: Number(payment.interest_amount),
      principalAmount: Number(payment.principal_amount),
      earlyInterestAmount: Number(payment.early_interest_amount),
      interestAdjustmentDelta: Number(payment.interest_adjustment_delta),
    })),
    ...topups.map((topup) => ({
      kind: "topup" as const,
      date: topup.topped_up_at,
      createdAt: topup.created_at,
      amount: Number(topup.amount),
      partialInterest: Number(topup.partial_interest),
    })),
  ];
}

function responseStatus(message: string) {
  if (message.includes("not found")) return 404;
  if (["Only", "between", "earlier", "oldest unpaid", "one month's interest", "reopen", "exceed", "cannot"].some((part) => message.includes(part))) return 400;
  return 503;
}

export async function GET(request: NextRequest, context: Context) {
  try {
    const { id, paymentId } = await context.params;
    const paidAt = request.nextUrl.searchParams.get("paidAt") || "";
    if (!validId(id) || !validId(paymentId) || !validDate(paidAt)) return NextResponse.json({ error: "Invalid payment date." }, { status: 400 });

    const expectedMonth = await db().begin(async (transaction) => {
      const [loan] = await transaction`select principal, monthly_interest_rate, start_date::text as start_date, payment_day from loans where id = ${id}::uuid`;
      const payments = await transaction`select id, amount, interest_amount, principal_amount, paid_at::text as paid_at, created_at::text as created_at, split_adjusted, early_interest_amount, interest_adjustment_delta from payments where loan_id = ${id}::uuid order by paid_at, created_at` as PaymentRow[];
      const payment = payments.find((row) => row.id === paymentId);
      if (!loan || !payment) throw new Error("Payment not found.");
      const events = paymentEvents(payments.filter((row) => row.id !== paymentId), await transaction`select amount, partial_interest, topped_up_at::text as topped_up_at, created_at::text as created_at from loan_topups where loan_id = ${id}::uuid order by topped_up_at, created_at` as TopupRow[]);
      const beforeEvent = events.filter((event) => event.date < paidAt || (event.date === paidAt && event.createdAt < payment.created_at));
      const beforeState = rebuildLoanLedger({
        principal: Number(loan.principal), rate: Number(loan.monthly_interest_rate), startDate: String(loan.start_date),
        paymentDay: Number(loan.payment_day), events: beforeEvent, asOf: paidAt,
      });
      const dueDate = beforeState.interestDueSince || beforeState.nextPaymentDate;
      const [year, month] = dueDate.slice(0, 10).split("-").map(Number);
      return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
    });
    return NextResponse.json({ expectedMonth });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to check the unpaid month.";
    return NextResponse.json({ error: message }, { status: responseStatus(message) });
  }
}

export async function PATCH(request: NextRequest, context: Context) {
  try {
    const { id, paymentId } = await context.params;
    const body = await request.json();
    const amount = cents(Number(body.amount));
    const paidAt = String(body.paidAt || "");
    const interestMonth = String(body.interestMonth || "");
    const method = String(body.method || "").trim().slice(0, 60) || null;
    const note = String(body.note || "").trim().slice(0, 240) || null;
    if (!validId(id) || !validId(paymentId) || !Number.isFinite(amount) || amount <= 0 || !validDate(paidAt) || paidAt > cambodiaToday() || !/^\d{4}-(0[1-9]|1[0-2])$/.test(interestMonth)) {
      return NextResponse.json({ error: "Please provide a valid amount, date, and interest month." }, { status: 400 });
    }

    const updated = await db().begin(async (transaction) => {
      const [loan] = await transaction`select principal, monthly_interest_rate, start_date::text as start_date, payment_day from loans where id = ${id}::uuid for update`;
      const [payment] = await transaction`select id, amount, interest_amount, principal_amount, paid_at::text as paid_at, created_at::text as created_at, split_adjusted, early_interest_amount, interest_adjustment_delta from payments where id = ${paymentId}::uuid and loan_id = ${id}::uuid for update`;
      if (!loan || !payment) throw new Error("Payment not found.");

      const payments = await transaction`select id, amount, interest_amount, principal_amount, paid_at::text as paid_at, created_at::text as created_at, split_adjusted, early_interest_amount, interest_adjustment_delta from payments where loan_id = ${id}::uuid order by paid_at, created_at` as PaymentRow[];
      const topups = await transaction`select amount, partial_interest, topped_up_at::text as topped_up_at, created_at::text as created_at from loan_topups where loan_id = ${id}::uuid order by topped_up_at, created_at` as TopupRow[];
      const latest = [...payments].sort((left, right) => right.paid_at.localeCompare(left.paid_at) || right.created_at.localeCompare(left.created_at))[0];
      if (String(latest.id) !== paymentId) throw new Error("Only the latest payment can be changed.");

      // Correcting the month label should not depend on reconstructing a legacy loan ledger.
      if (amount === cents(Number(payment.amount)) && paidAt === payment.paid_at.slice(0, 10)) {
        const [record] = await transaction`update payments set interest_month = ${Number(payment.interest_amount) > 0 ? `${interestMonth}-01` : null}::date, method = ${method}, note = ${note} where id = ${paymentId}::uuid returning id, amount, interest_amount, principal_amount, paid_at, interest_month, method, note`;
        return record;
      }

      const previousPaymentDate = payments.filter((row) => row.id !== paymentId).reduce((latestDate, row) => row.paid_at > latestDate ? row.paid_at : latestDate, String(loan.start_date));
      if (paidAt < previousPaymentDate) throw new Error(`Payment date cannot be earlier than ${previousPaymentDate}.`);

      const updatedPayment = { ...payment, amount, paid_at: paidAt } as PaymentRow;
      const updatedPayments = payments.map((row) => row.id === paymentId ? updatedPayment : row);
      const events = paymentEvents(updatedPayments, topups);
      const beforeEvent = events.filter((event) => event.date < paidAt || (event.date === paidAt && event.createdAt < payment.created_at));
      const beforeState = rebuildLoanLedger({
        principal: Number(loan.principal), rate: Number(loan.monthly_interest_rate), startDate: String(loan.start_date),
        paymentDay: Number(loan.payment_day), events: beforeEvent, asOf: paidAt,
      });
      const upcoming = Math.max(0, cents(beforeState.currentPrincipal * Number(loan.monthly_interest_rate) / 100 + beforeState.nextInterestAdjustment));
      const split = allocatePayment(amount, beforeState.currentPrincipal, beforeState.accruedInterest, upcoming, Number(loan.monthly_interest_rate), payment.split_adjusted ? Number(payment.interest_amount) : undefined);
      if (split.earlyInterest > 0 && paidAt >= beforeState.nextPaymentDate) throw new Error("Interest date changed. Please reopen the payment form.");
      const oneMonthInterest = cents(beforeState.currentPrincipal * Number(loan.monthly_interest_rate) / 100);
      if (split.interest > oneMonthInterest + 0.005) throw new Error("Record one month's interest at a time.");

      const [record] = await transaction`update payments set early_interest_amount = ${split.earlyInterest}, early_interest_due_date = ${split.earlyInterest > 0 ? beforeState.nextPaymentDate : null}::date, interest_adjustment_delta = ${split.adjustmentDelta}, amount = ${amount}, interest_amount = ${split.interest}, principal_amount = ${split.principalAmount}, paid_at = ${paidAt}, interest_month = ${split.interest > 0 ? `${interestMonth}-01` : null}::date, method = ${method}, note = ${note} where id = ${paymentId}::uuid returning id, amount, interest_amount, principal_amount, paid_at, interest_month, method, note`;

      const rebuilt = rebuildLoanLedger({
        principal: Number(loan.principal), rate: Number(loan.monthly_interest_rate), startDate: String(loan.start_date),
        paymentDay: Number(loan.payment_day), events: paymentEvents(updatedPayments.map((row) => row.id === paymentId ? {
          ...row, amount, interest_amount: split.interest, principal_amount: split.principalAmount,
          early_interest_amount: split.earlyInterest, interest_adjustment_delta: split.adjustmentDelta,
        } : row), topups), asOf: cambodiaToday(),
      });
      await transaction`update loans set current_principal = ${rebuilt.currentPrincipal}, accrued_interest = ${rebuilt.accruedInterest}, next_interest_adjustment = ${rebuilt.nextInterestAdjustment}, next_payment_date = ${rebuilt.nextPaymentDate}::date, interest_due_since = ${rebuilt.interestDueSince}::date, status = ${rebuilt.status} where id = ${id}::uuid`;
      return record;
    });

    return NextResponse.json(updated);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to update payment.";
    return NextResponse.json({ error: message }, { status: responseStatus(message) });
  }
}

export async function DELETE(_request: NextRequest, context: Context) {
  try {
    const { id, paymentId } = await context.params;
    if (!validId(id) || !validId(paymentId)) return NextResponse.json({ error: "Invalid payment." }, { status: 400 });

    await db().begin(async (transaction) => {
      const [loan] = await transaction`select principal, monthly_interest_rate, start_date::text as start_date, payment_day from loans where id = ${id}::uuid for update`;
      const payments = await transaction`select id, amount, interest_amount, principal_amount, paid_at::text as paid_at, created_at::text as created_at, split_adjusted, early_interest_amount, interest_adjustment_delta from payments where loan_id = ${id}::uuid order by paid_at, created_at` as PaymentRow[];
      const payment = payments.find((row) => row.id === paymentId);
      if (!loan || !payment) throw new Error("Payment not found.");
      const latest = [...payments].sort((left, right) => right.paid_at.localeCompare(left.paid_at) || right.created_at.localeCompare(left.created_at))[0];
      if (String(latest.id) !== paymentId) throw new Error("Only the latest payment can be deleted.");
      const topups = await transaction`select amount, partial_interest, topped_up_at::text as topped_up_at, created_at::text as created_at from loan_topups where loan_id = ${id}::uuid order by topped_up_at, created_at` as TopupRow[];
      const rebuilt = rebuildLoanLedger({
        principal: Number(loan.principal), rate: Number(loan.monthly_interest_rate), startDate: String(loan.start_date),
        paymentDay: Number(loan.payment_day), events: paymentEvents(payments.filter((row) => row.id !== paymentId), topups), asOf: cambodiaToday(),
      });
      await transaction`delete from payments where id = ${paymentId}::uuid`;
      await transaction`update loans set current_principal = ${rebuilt.currentPrincipal}, accrued_interest = ${rebuilt.accruedInterest}, next_interest_adjustment = ${rebuilt.nextInterestAdjustment}, next_payment_date = ${rebuilt.nextPaymentDate}::date, interest_due_since = ${rebuilt.interestDueSince}::date, status = ${rebuilt.status} where id = ${id}::uuid`;
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to delete payment.";
    return NextResponse.json({ error: message }, { status: responseStatus(message) });
  }
}
