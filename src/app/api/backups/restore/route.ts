import { NextRequest, NextResponse } from "next/server";
import { sessionFromRequest } from "@/lib/auth";
import { BackupValidationError, restoreDataBackup } from "@/lib/restore-backup";

export const runtime = "nodejs";
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;

export async function POST(request: NextRequest) {
  const session = await sessionFromRequest(request);
  if (session?.role !== "admin") return NextResponse.json({ error: "Administrator access required." }, { status: 403 });
  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_BACKUP_BYTES + 64 * 1024) return NextResponse.json({ error: "Backup file is too large. Maximum size is 20 MB." }, { status: 413 });
  try {
    const form = await request.formData();
    const file = form.get("backup");
    if (!(file instanceof File)) return NextResponse.json({ error: "Choose a JSON backup file." }, { status: 400 });
    if (file.size > MAX_BACKUP_BYTES) return NextResponse.json({ error: "Backup file is too large. Maximum size is 20 MB." }, { status: 413 });
    if (form.get("confirmation") !== "RESTORE") return NextResponse.json({ error: "Type RESTORE to confirm replacing the current records." }, { status: 400 });
    let content: unknown;
    try { content = JSON.parse(await file.text()); }
    catch { return NextResponse.json({ error: "The selected file is not valid JSON." }, { status: 400 }); }
    const restored = await restoreDataBackup(content);
    return NextResponse.json({ ok: true, restored });
  } catch (error) {
    if (error instanceof BackupValidationError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("Backup restore failed:", error);
    return NextResponse.json({ error: "Restore failed. No records were changed; check that the file matches this app's backup format and try again." }, { status: 503 });
  }
}
