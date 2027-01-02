import { db } from "@/lib/db";

export async function createDataBackup() {
  const sql = db();
  const { borrowers, loans, payments, topups, reminderLogs } = await sql.begin("isolation level repeatable read read only", async (tx) => ({
    borrowers: await tx`select * from borrowers order by created_at`,
    loans: await tx`select * from loans order by loan_number`,
    payments: await tx`select * from payments order by paid_at, created_at`,
    topups: await tx`select * from loan_topups order by topped_up_at, created_at`,
    reminderLogs: await tx`select * from reminder_logs order by sent_at`,
  }));
  return { version: 1, exportedAt: new Date().toISOString(), borrowers, loans, payments, topups, reminderLogs };
}
