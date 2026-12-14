import { oldestUnpaidDueDate } from "@/lib/payment-allocation";

type PaymentLedgerEvent = {
  kind: "payment";
  date: string;
  createdAt: string;
  amount: number;
  interestAmount: number;
  principalAmount: number;
  earlyInterestAmount: number;
  interestAdjustmentDelta: number;
};

type TopupLedgerEvent = {
  kind: "topup";
  date: string;
  createdAt: string;
  amount: number;
  partialInterest: number;
};

export type LoanLedgerEvent = PaymentLedgerEvent | TopupLedgerEvent;

type LoanLedgerInput = {
  principal: number;
  rate: number;
  startDate: string;
  paymentDay: number;
  events: LoanLedgerEvent[];
  asOf: string;
};

export type LoanLedgerState = {
  currentPrincipal: number;
  accruedInterest: number;
  nextInterestAdjustment: number;
  nextPaymentDate: string;
  interestDueSince: string | null;
  status: "active" | "paid";
};

const cents = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
const dateOnly = (value: string) => value.slice(0, 10);

function nextMonthlyDate(value: string, paymentDay: number) {
  const [year, month] = dateOnly(value).split("-").map(Number);
  const nextMonth = new Date(Date.UTC(year, month, 1));
  const lastDay = new Date(Date.UTC(nextMonth.getUTCFullYear(), nextMonth.getUTCMonth() + 1, 0)).getUTCDate();
  return `${nextMonth.getUTCFullYear()}-${String(nextMonth.getUTCMonth() + 1).padStart(2, "0")}-${String(Math.min(paymentDay, lastDay)).padStart(2, "0")}`;
}

export function rebuildLoanLedger(input: LoanLedgerInput): LoanLedgerState {
  let currentPrincipal = cents(input.principal);
  let accruedInterest = 0;
  let nextInterestAdjustment = 0;
  let nextPaymentDate = nextMonthlyDate(input.startDate, input.paymentDay);
  let interestDueSince: string | null = null;

  const accrueThrough = (date: string) => {
    while (currentPrincipal > 0 && nextPaymentDate <= date) {
      if (accruedInterest === 0) interestDueSince = nextPaymentDate;
      const installmentInterest = Math.max(0, cents(currentPrincipal * input.rate / 100 + nextInterestAdjustment));
      accruedInterest = Math.max(0, cents(accruedInterest + installmentInterest));
      if (accruedInterest === 0) interestDueSince = null;
      nextInterestAdjustment = 0;
      nextPaymentDate = nextMonthlyDate(nextPaymentDate, input.paymentDay);
    }
  };

  const events = [...input.events].sort((left, right) =>
    dateOnly(left.date).localeCompare(dateOnly(right.date)) || left.createdAt.localeCompare(right.createdAt)
  );

  for (const event of events) {
    accrueThrough(dateOnly(event.date));
    if (event.kind === "topup") {
      const fullInterest = cents(event.amount * input.rate / 100);
      currentPrincipal = cents(currentPrincipal + event.amount);
      nextInterestAdjustment = cents(nextInterestAdjustment + event.partialInterest - fullInterest);
      continue;
    }

    const interestSettlingAccrued = Math.max(0, cents(event.interestAmount - event.earlyInterestAmount));
    accruedInterest = Math.max(0, cents(accruedInterest - interestSettlingAccrued));
    currentPrincipal = Math.max(0, cents(currentPrincipal - event.principalAmount));
    nextInterestAdjustment = cents(nextInterestAdjustment - event.interestAdjustmentDelta);
    const monthlyInterest = cents(currentPrincipal * input.rate / 100);
    interestDueSince = oldestUnpaidDueDate(accruedInterest, monthlyInterest, nextPaymentDate, input.paymentDay, interestDueSince);
  }

  accrueThrough(dateOnly(input.asOf));
  return {
    currentPrincipal,
    accruedInterest,
    nextInterestAdjustment,
    nextPaymentDate,
    interestDueSince: accruedInterest > 0 ? interestDueSince : null,
    status: currentPrincipal === 0 && accruedInterest === 0 ? "paid" : "active",
  };
}

