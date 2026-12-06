"use server";

export interface ComplaintLedgerSyncInput {
  complaintId: string;
  recordType?: "Complaint" | "Dish Feedback";
  createdAtIst?: string;
  messId: string;
  category: string;
  subject?: string;
  studentName: string;
  studentEmail: string;
  message: string;
  replyText?: string;
  repliedAtIst?: string;
  status: "solved" | "unsolved";
}

function sanitizeSheetCell(value: unknown): string {
  const str = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .trim();
  return /^[=+\-@\t\r]/.test(str) ? `'${str}` : str.slice(0, 3000);
}

export function formatIstTimestamp(date: Date = new Date()): string {
  return date.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "short",
    timeStyle: "short",
  });
}

function toSheetPayload(input: ComplaintLedgerSyncInput) {
  return {
    entryId: sanitizeSheetCell(input.complaintId),
    complaintId: sanitizeSheetCell(input.complaintId),
    recordType: input.recordType ?? "Complaint",
    createdAtIst: input.createdAtIst !== undefined ? sanitizeSheetCell(input.createdAtIst) : undefined,
    messId: sanitizeSheetCell(input.messId),
    category: sanitizeSheetCell(input.category),
    subject: sanitizeSheetCell(input.subject ?? ""),
    studentName: sanitizeSheetCell(input.studentName),
    studentEmail: sanitizeSheetCell(input.studentEmail),
    message: sanitizeSheetCell(input.message),
    replyText: input.replyText !== undefined ? sanitizeSheetCell(input.replyText) : undefined,
    repliedAtIst: input.repliedAtIst !== undefined ? sanitizeSheetCell(input.repliedAtIst) : undefined,
    status: input.status,
  };
}

async function postToAppsScript(bodyParams: Record<string, string>, timeoutMs = 25_000): Promise<void> {
  const endpoint = process.env.COMPLAINTS_APPS_SCRIPT_URL || process.env.GOOGLE_APPS_SCRIPT_URL;
  const secretKey = process.env.GOOGLE_APPS_SCRIPT_SECRET;
  if (!endpoint || !secretKey) {
    throw new Error("Complaint sheet is not configured.");
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ secretKey, ...bodyParams }),
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Sheet rejected the request (HTTP ${response.status}).`);
  }
  if (/<html|accounts\.google\.com/i.test(text)) {
    throw new Error("Apps Script is not deployed for 'Anyone' access.");
  }

  try {
    const json = JSON.parse(text);
    if (json && (json.success === false || json.status === "error" || json.error)) {
      throw new Error(`Apps Script error: ${json.error ?? json.message ?? "unknown"}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Apps Script error")) throw err;
  }
}

export async function syncComplaintToSheetSync(input: ComplaintLedgerSyncInput): Promise<void> {
  const item = toSheetPayload(input);
  const params: Record<string, string> = {
    entryId: item.entryId,
    complaintId: item.complaintId,
    recordType: item.recordType,
    messId: item.messId,
    category: item.category,
    subject: item.subject,
    studentName: item.studentName,
    studentEmail: item.studentEmail,
    message: item.message,
    status: item.status,
  };
  if (item.createdAtIst !== undefined) params.createdAtIst = item.createdAtIst;
  if (item.replyText !== undefined) params.replyText = item.replyText;
  if (item.repliedAtIst !== undefined) params.repliedAtIst = item.repliedAtIst;

  await postToAppsScript(params, 25_000);
}

export async function syncComplaintsBatchToSheet(inputs: ComplaintLedgerSyncInput[]): Promise<void> {
  if (inputs.length === 0) return;
  const batch = inputs.map(toSheetPayload);
  await postToAppsScript({ batchJson: JSON.stringify(batch) }, 30_000);
}

export async function syncComplaintToSheet(input: ComplaintLedgerSyncInput): Promise<void> {
  await syncComplaintToSheetSync(input);
}