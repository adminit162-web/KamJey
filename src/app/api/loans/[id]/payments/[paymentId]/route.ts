import { NextRequest, NextResponse } from "next/server";
import { allocatePayment, oldestUnpaidDueDate } from "@/lib/payment-allocation";
import { cambodiaToday } from "@/lib/dates";
import { db } from "@/lib/db";

const validId = (value: string) => /^[0-9a-f-]{36}$/i.test(value);
const validDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
const sqlDate = (value: unknown) => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
const cents = (value: number) => Math.round(value * 100) / 100;

type Context = { params: Promise<{ id: string; paymentId: string }> };

function responseStatus(message: string) {
  if (message.includes("not found")) return 404;
  if (message.includes("Only") || message.includes("closed") || message.includes("between") || message.includes("earlier") || message.includes("depends") || message.includes("exceed") || message.includes("one month's interest")) return 400;
  return 503;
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
    const today = cambodiaToday();
    if (!validId(id) || !validId(paymentId) || !Number.isFinite(amount) || amount <= 0 || !validDate(paidAt) || paidAt > today || !/^\d{4}-(0[1-9]|1[0-2])$/.test(interestMonth)) {
      return NextResponse.json({ error: "Please provide a valid amount and date." }, { status: 400 });
    }

    const updated = await db().begin(async (transaction) => {
      const [loan] = await transaction`select current_principal, accrued_interest, monthly_interest_rate, next_interest_adjustment, interest_due_since, next_payment_date, payment_day, previous_monthly_date(next_payment_date, payment_day) as period_start, next_monthly_date(start_date, payment_day) as first_due from loans where id = ${id}::uuid for update`;
      const [payment] = await transaction`select id, amount, interest_amount, principal_amount, paid_at, split_adjusted, early_interest_amount, early_interest_due_date, interest_adjustment_delta from payments where id = ${paymentId}::uuid and loan_id = ${id}::uuid for update`;
      if (!loan || !payment) throw new Error("Payment not found.");

      const [latest] = await transaction`select id from payments where loan_id = ${id}::uuid order by paid_at desc, created_at desc limit 1`;
      if (String(latest.id) !== paymentId) throw new Error("Only the most recent payment can be changed.");
      const [previousPayment] = await transaction`select paid_at from payments where loan_id = ${id}::uuid and id <> ${paymentId}::uuid order by paid_at desc, created_at desc limit 1`;
      const [laterTopup] = await transaction`select id from loan_topups where loan_id = ${id}::uuid and topped_up_at > ${payment.paid_at}::date limit 1`;
      if (laterTopup) throw new Error("A later top-up depends on this payment, so it cannot be changed.");

      if (payment.early_interest_due_date && sqlDate(payment.early_interest_due_date) !== sqlDate(loan.next_payment_date)) throw new Error("This payment belongs to a closed interest period.");
      const periodStart = sqlDate(loan.period_start);
      const periodEnd = sqlDate(loan.next_payment_date);
      if (sqlDate(payment.paid_at) < periodStart) throw new Error("This payment belongs to a closed interest period.");
      if (paidAt < periodStart || paidAt > periodEnd) throw new Error(`Payment date must be between ${periodStart} and ${periodEnd}.`);
      if (previousPayment && paidAt < sqlDate(previousPayment.paid_at)) throw new Error(`Payment date cannot be earlier than ${sqlDate(previousPayment.paid_at)}.`);

      const restoredPrincipal = cents(Number(loan.current_principal) + Number(payment.principal_amount));
      const restoredInterest = cents(Number(loan.accrued_interest) + Number(payment.interest_amount) - Number(payment.early_interest_amount));
      const restoredAdjustment = cents(Number(loan.next_interest_adjustment) + Number(payment.interest_adjustment_delta));
      const upcoming = paidAt < periodEnd ? Math.max(0, cents(restoredPrincipal * Number(loan.monthly_interest_rate) / 100 + restoredAdjustment)) : 0;
      // Existing adjusted payments retain the explicit interest portion when edited.
      const split = allocatePayment(amount, restoredPrincipal, restoredInterest, upcoming, Number(loan.monthly_interest_rate), payment.split_adjusted ? Number(payment.interest_amount) : undefined);
      const oneMonthInterest = cents(restoredPrincipal * Number(loan.monthly_interest_rate) / 100);
      if (split.interest > oneMonthInterest + 0.005) throw new Error("Record one month's interest at a time.");
      const interestAmount = split.interest;
      const principalAmount = split.principalAmount;
      const currentPrincipal = cents(restoredPrincipal - principalAmount);
      const accruedInterest = split.accruedAfter;
      const interestDueSince = oldestUnpaidDueDate(accruedInterest, cents(restoredPrincipal * Number(loan.monthly_interest_rate) / 100), sqlDate(loan.next_payment_date), Number(loan.payment_day), sqlDate(loan.first_due));

      const [record] = await transaction`update payments set early_interest_amount = ${split.earlyInterest}, early_interest_due_date = ${split.earlyInterest > 0 ? periodEnd : null}::date, interest_adjustment_delta = ${split.adjustmentDelta}, amount = ${amount}, interest_amount = ${interestAmount}, principal_amount = ${principalAmount}, paid_at = ${paidAt}, interest_month = ${interestAmount > 0 ? `${interestMonth}-01` : null}::date, method = ${method}, note = ${note} where id = ${paymentId}::uuid returning id, amount, interest_amount, principal_amount, paid_at, interest_month, method, note`;
      await transaction`update loans set next_interest_adjustment = ${restoredAdjustment - split.adjustmentDelta}, current_principal = ${currentPrincipal}, accrued_interest = ${accruedInterest}, interest_due_since = ${interestDueSince}::date, status = case when ${currentPrincipal}::numeric = 0 and ${accruedInterest}::numeric = 0 then 'paid' else 'active' end where id = ${id}::uuid`;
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
      const [loan] = await transaction`select current_principal, accrued_interest, monthly_interest_rate, next_interest_adjustment, interest_due_since, next_payment_date, payment_day, previous_monthly_date(next_payment_date, payment_day) as period_start, next_monthly_date(start_date, payment_day) as first_due from loans where id = ${id}::uuid for update`;
      const [payment] = await transaction`select id, interest_amount, principal_amount, paid_at, split_adjusted, early_interest_amount, early_interest_due_date, interest_adjustment_delta from payments where id = ${paymentId}::uuid and loan_id = ${id}::uuid for update`;
      if (!loan || !payment) throw new Error("Payment not found.");

      const [latest] = await transaction`select id from payments where loan_id = ${id}::uuid order by paid_at desc, created_at desc limit 1`;
      if (String(latest.id) !== paymentId) throw new Error("Only the most recent payment can be deleted.");
      const [laterTopup] = await transaction`select id from loan_topups where loan_id = ${id}::uuid and topped_up_at > ${payment.paid_at}::date limit 1`;
      if (laterTopup) throw new Error("A later top-up depends on this payment, so it cannot be deleted.");
      if (payment.early_interest_due_date && sqlDate(payment.early_interest_due_date) !== sqlDate(loan.next_payment_date)) throw new Error("This payment belongs to a closed interest period.");
      const periodStart = sqlDate(loan.period_start);
      if (sqlDate(payment.paid_at) < periodStart) throw new Error("This payment belongs to a closed interest period.");

      const currentPrincipal = cents(Number(loan.current_principal) + Number(payment.principal_amount));
      const accruedInterest = cents(Number(loan.accrued_interest) + Number(payment.interest_amount) - Number(payment.early_interest_amount));
      const interestDueSince = oldestUnpaidDueDate(accruedInterest, cents(currentPrincipal * Number(loan.monthly_interest_rate) / 100), sqlDate(loan.next_payment_date), Number(loan.payment_day), sqlDate(loan.first_due));
      await transaction`delete from payments where id = ${paymentId}::uuid`;
      await transaction`update loans set next_interest_adjustment = next_interest_adjustment + ${Number(payment.interest_adjustment_delta)}, current_principal = ${currentPrincipal}, accrued_interest = ${accruedInterest}, interest_due_since = ${interestDueSince}::date, status = case when ${currentPrincipal}::numeric = 0 and ${accruedInterest}::numeric = 0 then 'paid' else 'active' end where id = ${id}::uuid`;
    });

    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unable to delete payment.";
    return NextResponse.json({ error: message }, { status: responseStatus(message) });
  }
}
