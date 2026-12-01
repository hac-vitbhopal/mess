"use server";

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { adminAuth, adminDb } from "./firebase-admin";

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

/** Server-side so it works regardless of Firestore client rules. */
export const setComplaintStatus = createServerFn({ method: "POST" })
  .validator((data: unknown) => StatusSchema.parse(data))
  .handler(async ({ data }) => {
    if (!adminDb) throw new Error("Firebase Admin is not configured on the server.");
    const ref = adminDb.collection("complaints").doc(data.complaintId);
    const snap = await ref.get();
    if (!snap.exists) throw new Error("Complaint no longer exists.");

    const messId = String(snap.data()?.messId ?? "all");
    const { db, operatorRole } = await requireMessOperator(data.idToken, messId);

    await ref.update({ status: data.status });
    await db.collection("admin_audit_logs").add({
      messId,
      action: "Complaint Status Update",
      details: `Marked complaint from ${snap.data()?.studentName ?? "Student"} as ${data.status}`,
      operatorRole,
      timestamp: new Date(),
    });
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

    await ref.update({
      replyText: data.replyText,
      replyMessId,
      repliedAt: new Date(),
      replySeenByStudent: false,
      ...(data.markSolved ? { status: "solved" } : {}),
    });

    await db.collection("admin_audit_logs").add({
      messId,
      action: "Complaint Replied",
      details: `Replied to complaint from ${complaintData.studentName ?? "Student"}: "${data.replyText.slice(0, 80)}"`,
      operatorRole,
      timestamp: new Date(),
    });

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