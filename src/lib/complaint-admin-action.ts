"use server";

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { adminAuth, adminDb } from "./firebase-admin";
import {
  formatIstTimestamp,
  syncComplaintsBatchToSheet,
  syncComplaintToSheetSync,
} from "./complaint-sheets-sync";
import { sanitizePlainText } from "./security";

const StatusSchema = z.object({
  idToken: z.string().min(20),
  complaintId: z.string().min(1).max(150),
  status: z.enum(["solved", "unsolved"]),
});

const DeleteSchema = z.object({
  idToken: z.string().min(20),
  complaintId: z.string().min(1).max(150),
});

const ReplySchema = z.object({
  idToken: z.string().min(20),
  complaintId: z.string().min(1).max(150),
  replyText: z.string().trim().min(1, "Reply cannot be empty").max(2000, "Max 2000 characters"),
  markSolved: z.boolean().optional(),
});

const BackfillSchema = z.object({
  idToken: z.string().min(20),
  messId: z.string().max(50).optional(),
});

function formatFirestoreIst(ts: unknown): string {
  if (ts && typeof ts === "object" && "toDate" in ts && typeof ts.toDate === "function") {
    return formatIstTimestamp(ts.toDate());
  }
  return "";
}

function getFirestoreMillis(ts: unknown): number {
  if (ts && typeof ts === "object" && "toMillis" in ts && typeof ts.toMillis === "function") {
    return Number(ts.toMillis()) || 0;
  }
  if (ts && typeof ts === "object" && "toDate" in ts && typeof ts.toDate === "function") {
    return ts.toDate().getTime() || 0;
  }
  return 0;
}

async function requireSuperAdmin(idToken: string) {
  if (!adminAuth || !adminDb) throw new Error("Firebase Admin is not configured on the server.");
  const token = await adminAuth.verifyIdToken(idToken);
  if (token.role !== "super-admin") throw new Error("Super admin access required.");
  return { auth: adminAuth, db: adminDb, token };
}

async function requireMessOperator(idToken: string, targetMessId: string) {
  if (!adminAuth || !adminDb) throw new Error("Firebase Admin is not configured on the server.");
  const token = await adminAuth.verifyIdToken(idToken);
  const role = token.role as string | undefined;
  const tokenMessId = token.messId as string | undefined;

  const isPrivileged = role === "super-admin" || role === "nutritionist" || role === "technical";
  const isAssignedMessAdmin = role === "admin" && tokenMessId === targetMessId;

  if (!isPrivileged && !isAssignedMessAdmin) {
    throw new Error("Unauthorized to manage complaints for this mess.");
  }

  return {
    auth: adminAuth,
    db: adminDb,
    token,
    operatorRole: role || "admin",
    replyMessId: tokenMessId || targetMessId,
  };
}

export const setComplaintStatus = createServerFn({ method: "POST" })
  .validator((data: unknown) => StatusSchema.parse(data))
  .handler(async ({ data }) => {
    if (!adminDb) throw new Error("Firebase Admin is not configured on the server.");
    const ref = adminDb.collection("complaints").doc(data.complaintId);
    const snap = await ref.get();
    if (!snap.exists) throw new Error("Complaint no longer exists.");

    const complaintData = snap.data()!;
    const messId = String(complaintData.messId ?? "all");
    const { db, operatorRole } = await requireMessOperator(data.idToken, messId);

    await ref.update({ status: data.status });
    await db.collection("admin_audit_logs").add({
      messId,
      action: "Complaint Status Update",
      details: `Marked complaint from ${complaintData.studentName ?? "Student"} as ${data.status}`,
      operatorRole,
      timestamp: new Date(),
    });

    try {
      await syncComplaintToSheetSync({
        complaintId: data.complaintId,
        recordType: "Complaint",
        createdAtIst: formatFirestoreIst(complaintData.createdAt),
        messId,
        category: String(complaintData.category ?? "Other"),
        subject: String(complaintData.mess ?? messId),
        studentName: String(complaintData.studentName ?? "Anonymous"),
        studentEmail: String(complaintData.studentEmail ?? complaintData.email ?? ""),
        message: String(complaintData.message ?? ""),
        replyText: String(complaintData.replyText ?? ""),
        repliedAtIst: formatFirestoreIst(complaintData.repliedAt),
        status: data.status,
      });
    } catch (err) {
      console.error("[complaint-admin] Sheet status sync failed:", err);
    }

    return { success: true, status: data.status };
  });

export const replyToComplaint = createServerFn({ method: "POST" })
  .validator((data: unknown) => ReplySchema.parse(data))
  .handler(async ({ data }) => {
    if (!adminDb) throw new Error("Firebase Admin is not configured on the server.");
    const ref = adminDb.collection("complaints").doc(data.complaintId);
    const snap = await ref.get();
    if (!snap.exists) throw new Error("Complaint no longer exists.");

    const complaintData = snap.data()!;
    const messId = String(complaintData.messId ?? "all");
    const { db, operatorRole, replyMessId } = await requireMessOperator(data.idToken, messId);

    const cleanReply = sanitizePlainText(data.replyText);
    if (!cleanReply) throw new Error("Reply cannot be empty after sanitization.");

    const now = new Date();
    const nextStatus: "solved" | "unsolved" = data.markSolved
      ? "solved"
      : complaintData.status === "solved"
        ? "solved"
        : "unsolved";

    await ref.update({
      replyText: cleanReply,
      replyMessId,
      repliedAt: now,
      replySeenByStudent: false,
      ...(data.markSolved ? { status: "solved" } : {}),
    });

    await db.collection("admin_audit_logs").add({
      messId,
      action: "Complaint Replied",
      details: `Replied to complaint from ${complaintData.studentName ?? "Student"}: "${cleanReply.slice(0, 80)}"`,
      operatorRole,
      timestamp: now,
    });

    try {
      await syncComplaintToSheetSync({
        complaintId: data.complaintId,
        recordType: "Complaint",
        createdAtIst: formatFirestoreIst(complaintData.createdAt),
        messId,
        category: String(complaintData.category ?? "Other"),
        subject: String(complaintData.mess ?? messId),
        studentName: String(complaintData.studentName ?? "Anonymous"),
        studentEmail: String(complaintData.studentEmail ?? complaintData.email ?? ""),
        message: String(complaintData.message ?? ""),
        replyText: cleanReply,
        repliedAtIst: formatIstTimestamp(now),
        status: nextStatus,
      });
    } catch (err) {
      console.error("[complaint-admin] Sheet reply sync failed:", err);
    }

    return { success: true };
  });

export const deleteComplaint = createServerFn({ method: "POST" })
  .validator((data: unknown) => DeleteSchema.parse(data))
  .handler(async ({ data }) => {
    const { db } = await requireSuperAdmin(data.idToken);
    const ref = db.collection("complaints").doc(data.complaintId);
    const snap = await ref.get();
    if (!snap.exists) return { success: true };
    await ref.delete();
    await db.collection("admin_audit_logs").add({
      messId: String(snap.data()?.messId ?? "all"),
      action: "Complaint Deleted",
      details: `Removed complaint report from ${snap.data()?.studentName ?? "Student"}`,
      operatorRole: "super-admin",
      timestamp: new Date(),
    });
    return { success: true };
  });

/** Idempotent batch backfill of ALL messes' complaints and dish feedback into Complaints_Ledger (oldest -> newest). */
export const backfillComplaintsToSheet = createServerFn({ method: "POST" })
  .validator((data: unknown) => BackfillSchema.parse(data))
  .handler(async ({ data }) => {
    if (!adminAuth || !adminDb) {
      throw new Error("Firebase Admin is not configured on the server.");
    }

    const token = await adminAuth.verifyIdToken(data.idToken);
    const role = token.role as string | undefined;

    const isPrivileged = role === "super-admin" || role === "nutritionist" || role === "technical";
    if (!isPrivileged && role !== "admin") {
      throw new Error("Unauthorized to backfill complaints ledger.");
    }

    const [complaintsSnap, feedbackSnap] = await Promise.all([
      adminDb.collection("complaints").get(),
      adminDb.collection("item_feedback").get(),
    ]);

    const sortedEntries = [
      ...complaintsSnap.docs.map((doc) => {
        const d = doc.data();
        const messId = String(d.messId ?? "all");
        const status: "solved" | "unsolved" = d.status === "solved" ? "solved" : "unsolved";
        return {
          createdAtMs: getFirestoreMillis(d.createdAt),
          payload: {
            complaintId: doc.id,
            recordType: "Complaint" as const,
            createdAtIst: formatFirestoreIst(d.createdAt),
            messId,
            category: String(d.category ?? "Other"),
            subject: String(d.mess ?? messId),
            studentName: String(d.studentName ?? "Anonymous"),
            studentEmail: String(d.studentEmail ?? d.email ?? ""),
            message: String(d.message ?? ""),
            replyText: String(d.replyText ?? ""),
            repliedAtIst: formatFirestoreIst(d.repliedAt),
            status,
          },
        };
      }),
      ...feedbackSnap.docs.map((doc) => {
        const f = doc.data();
        const messId = String(f.messId ?? "all");
        const status: "solved" | "unsolved" = f.status === "solved" ? "solved" : "unsolved";
        const ratingPart = typeof f.rating === "number" ? ` (${f.rating}/5★)` : "";
        return {
          createdAtMs: getFirestoreMillis(f.createdAt),
          payload: {
            complaintId: doc.id,
            recordType: "Dish Feedback" as const,
            createdAtIst: formatFirestoreIst(f.createdAt),
            messId,
            category: String(f.mealKey ?? "Meal"),
            subject: `${String(f.itemName ?? "Dish")}${ratingPart}`,
            studentName: String(f.studentName ?? "Anonymous"),
            studentEmail: String(f.studentEmail ?? ""),
            message: String(f.comment || `Rated ${f.rating ?? ""}/5★`),
            replyText: String(f.replyText ?? ""),
            repliedAtIst: formatFirestoreIst(f.repliedAt),
            status,
          },
        };
      }),
    ].sort((a, b) => a.createdAtMs - b.createdAtMs);

    const allItems = sortedEntries.map((entry) => entry.payload);
    await syncComplaintsBatchToSheet(allItems);

    await adminDb.collection("admin_audit_logs").add({
      messId: data.messId || "all",
      action: "All-Mess Ledger Sync",
      details: `Synced ${complaintsSnap.size} complaints and ${feedbackSnap.size} feedback items across all messes (oldest to newest).`,
      operatorRole: role || "admin",
      timestamp: new Date(),
    });

    return {
      success: true,
      total: allItems.length,
      synced: allItems.length,
      failed: 0,
    };
  });