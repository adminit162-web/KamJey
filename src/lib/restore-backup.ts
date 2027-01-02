import { db } from "@/lib/db";
import type postgres from "postgres";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tables = {
  borrowers: ["id", "full_name", "phone", "telegram_chat_id", "address", "notes", "created_at"],
  loans: ["id", "loan_number", "borrower_id", "principal", "monthly_interest_rate", "start_date", "due_date", "current_principal", "accrued_interest", "next_interest_adjustment", "next_payment_date", "interest_due_since", "payment_day", "status", "management", "notes", "created_at"],
  payments: ["id", "loan_id", "amount", "interest_amount", "principal_amount", "paid_at", "interest_month", "method", "note", "created_at", "split_adjusted", "early_interest_amount", "early_interest_due_date", "interest_adjustment_delta"],
  topups: ["id", "loan_id", "amount", "topped_up_at", "partial_interest", "principal_before", "principal_after", "note", "created_at"],
  reminderLogs: ["id", "loan_id", "reminder_kind", "sent_at", "status", "error_message", "attempt_count", "updated_at"],
} as const;

type TableName = keyof typeof tables;
type Row = Record<string, unknown>;
type Backup = Record<TableName, Row[]> & { version: number };
type Transaction = postgres.TransactionSql;

export class BackupValidationError extends Error {}

function fail(message: string): never { throw new BackupValidationError(message); }

function record(value: unknown, label: string): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${label} must be an object.`);
  return value as Row;
}

function rows(value: unknown, label: string): Row[] {
  if (!Array.isArray(value)) fail(`${label} must be an array.`);
  return value.map((item, index) => record(item, `${label}[${index}]`));
}

function validateBackup(value: unknown): Backup {
  const backup = record(value, "Backup file");
  if (backup.version !== 1) fail("Unsupported backup version.");
  const result: Backup = {
    version: 1,
    borrowers: rows(backup.borrowers, "borrowers"),
    loans: rows(backup.loans, "loans"),
    payments: rows(backup.payments, "payments"),
    topups: rows(backup.topups, "topups"),
    reminderLogs: rows(backup.reminderLogs, "reminderLogs"),
  };
  const borrowerIds = new Set<string>();
  for (const [index, borrower] of result.borrowers.entries()) {
    if (typeof borrower.id !== "string" || !UUID.test(borrower.id)) fail(`Borrower ${index + 1} has an invalid ID.`);
    if (typeof borrower.full_name !== "string" || !borrower.full_name.trim()) fail(`Borrower ${index + 1} is missing a name.`);
    if (borrowerIds.has(borrower.id)) fail("Backup contains duplicate borrower IDs.");
    borrowerIds.add(borrower.id);
  }
  const loanIds = new Set<string>();
  const loanNumbers = new Set<string>();
  for (const [index, loan] of result.loans.entries()) {
    if (typeof loan.id !== "string" || !UUID.test(loan.id) || typeof loan.borrower_id !== "string" || !borrowerIds.has(loan.borrower_id)) fail(`Loan ${index + 1} has an invalid ID or borrower reference.`);
    const loanNumber = String(loan.loan_number ?? "");
    if (!/^\d+$/.test(loanNumber) || loanNumbers.has(loanNumber)) fail(`Loan ${index + 1} has a missing or duplicate loan number.`);
    if (loanIds.has(loan.id)) fail("Backup contains duplicate loan IDs.");
    loanIds.add(loan.id);
    loanNumbers.add(loanNumber);
  }
  for (const name of ["payments", "topups", "reminderLogs"] as const) {
    for (const [index, item] of result[name].entries()) {
      if (typeof item.id !== "string" || !UUID.test(item.id) || typeof item.loan_id !== "string" || !loanIds.has(item.loan_id)) fail(`${name} record ${index + 1} has an invalid ID or loan reference.`);
    }
  }
  return result;
}

const defaults: Partial<Record<TableName, Record<string, unknown>>> = {
  payments: { interest_amount: 0, principal_amount: 0, split_adjusted: false, early_interest_amount: 0, interest_adjustment_delta: 0 },
  reminderLogs: { status: "sent", error_message: null, attempt_count: 1, updated_at: null },
};

async function insertRows(tx: Transaction, table: TableName, records: Row[]) {
  const tableName = table === "topups" ? "loan_topups" : table === "reminderLogs" ? "reminder_logs" : table;
  const columns = tables[table];
  for (const row of records) {
    const values = columns.map((column) => {
      if (column === "updated_at" && table === "reminderLogs") return row[column] ?? row.sent_at ?? new Date().toISOString();
      return row[column] ?? defaults[table]?.[column] ?? null;
    });
    const identifiers = columns.map((column) => `"${column}"`).join(", ");
    const parameters = values.map((_, index) => `$${index + 1}`).join(", ");
    await tx.unsafe(`insert into "${tableName}" (${identifiers}) values (${parameters})`, values as never[]);
  }
}

export async function restoreDataBackup(input: unknown) {
  const backup = validateBackup(input);
  const sql = db();
  await sql.begin(async (tx) => {
    await tx`delete from reminder_logs`;
    await tx`delete from payments`;
    await tx`delete from loan_topups`;
    await tx`delete from loans`;
    await tx`delete from borrowers`;
    await insertRows(tx, "borrowers", backup.borrowers);
    await insertRows(tx, "loans", backup.loans);
    await insertRows(tx, "payments", backup.payments);
    await insertRows(tx, "topups", backup.topups);
    await insertRows(tx, "reminderLogs", backup.reminderLogs);
    await tx`select setval('loan_number_seq', coalesce((select max(loan_number) from loans), 0) + 1, false)`;
  });
  return { borrowers: backup.borrowers.length, loans: backup.loans.length, payments: backup.payments.length, topups: backup.topups.length, reminderLogs: backup.reminderLogs.length };
}
