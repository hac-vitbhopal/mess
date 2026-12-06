"use server";

import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import admin from "firebase-admin";
import { adminAuth, adminDb } from "./firebase-admin";
import { checkRateLimit, sanitizePlainText } from "./security";
import {
  formatIstTimestamp,
  syncComplaintsBatchToSheet,
  syncComplaintToSheetSync,
} from "./complaint-sheets-sync";

const FeedbackSubmitSchema = z.object({
  studentName: z.string().trim().min(1).max(80),
  studentEmail: z.string().trim().email().max(254).optional().or(z.literal("")),
  messId: z.string().trim().min(1).max(50),
  mealKey: z.enum(["breakfast", "lunch", "snacks", "dinner"]),
  itemName: z.string().trim().min(1).max(150),
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(1000).optional(),
});

const FeedbackStatusSchema = z.object({
  idToken: z.string().min(20),
  feedbackId: z.string().min(1).max(150),
  status: z.enum(["solved", "unsolved"]),
});

const BackfillFeedbackSchema = z.object({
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

export const submitFeedbackWithSheetSync = createServerFn({ method: "POST" })
  .validator((data: unknown) => {
    const parsed = FeedbackSubmitSchema.safeParse(data);
    if (!parsed.success) throw new Error("Invalid dish feedback payload.");
    return parsed.data;
  })
  .handler(async ({ data }) => {
    if (!adminDb) throw new Error("Firebase Admin is not configured on the server.");

    const rateKey = `feedback:${(data.studentEmail || data.studentName).toLowerCase()}`;
    if (!checkRateLimit(rateKey, 20, 60 * 60 * 1000)) {
      throw new Error("Too many feedback entries submitted. Please try again later.");
    }

    const cleanName = sanitizePlainText(data.studentName) || "Anonymous";
    const cleanEmail = (data.studentEmail || "").toLowerCase().trim();
    const cleanMessId = sanitizePlainText(data.messId);
    const cleanItemName = sanitizePlainText(data.itemName);
    const cleanComment = data.comment ? sanitizePlainText(data.comment) : "";
    const createdAtIst = formatIstTimestamp();

    const docRef = adminDb.collection("item_feedback").doc();
    await docRef.set({
      studentName: cleanName,
      studentEmail: cleanEmail,
      messId: cleanMessId,
      mealKey: data.mealKey,
      itemName: cleanItemName,
      rating: data.rating,
      comment: cleanComment,
      status: "unsolved",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    try {
      await syncComplaintToSheetSync({
        complaintId: docRef.id,
        recordType: "Dish Feedback",
        createdAtIst,
        messId: cleanMessId,
        category: data.mealKey,
        subject: `${cleanItemName} (${data.rating}/5★)`,
        studentName: cleanName,
        studentEmail: cleanEmail,
        message: cleanComment || `Rated ${data.rating}/5★`,
        status: "unsolved",
      });
    } catch (err) {
      console.error("[feedback-action] Sheet create sync failed:", err);
    }

    return { success: true, feedbackId: docRef.id };
  });

export const setFeedbackStatusWithSheetSync = createServerFn({ method: "POST" })
  .validator((data: unknown) => FeedbackStatusSchema.parse(data))
  .handler(async ({ data }) => {
    if (!adminAuth || !adminDb) {
      throw new Error("Firebase Admin is not configured on the server.");
    }

    const token = await adminAuth.verifyIdToken(data.idToken);
    const feedbackRef = adminDb.collection("item_feedback").doc(data.feedbackId);
    const feedbackSnap = await feedbackRef.get();
    if (!feedbackSnap.exists) throw new Error("Feedback no longer exists.");

    const feedback = feedbackSnap.data()!;
    const role = token.role;
    const mayUpdate =
      role === "super-admin" ||
      role === "nutritionist" ||
      role === "technical" ||
      (role === "admin" && token.messId === feedback.messId);
    if (!mayUpdate) throw new Error("Unauthorized to update feedback for this mess.");

    await feedbackRef.update({ status: data.status });

    try {
      const ratingPart = typeof feedback.rating === "number" ? ` (${feedback.rating}/5★)` : "";
      await syncComplaintToSheetSync({
        complaintId: data.feedbackId,
        recordType: "Dish Feedback",
        createdAtIst: formatFirestoreIst(feedback.createdAt),
        messId: String(feedback.messId ?? "all"),
        category: String(feedback.mealKey ?? "Meal"),
        subject: `${String(feedback.itemName ?? "Dish")}${ratingPart}`,
        studentName: String(feedback.studentName ?? "Anonymous"),
        studentEmail: String(feedback.studentEmail ?? ""),
        message: String(feedback.comment || `Rated ${feedback.rating ?? ""}/5★`),
        replyText: String(feedback.replyText ?? ""),
        repliedAtIst: formatFirestoreIst(feedback.repliedAt),
        status: data.status,
      });
    } catch (err) {
      console.error("[feedback-action] Sheet status sync failed:", err);
    }

    return { success: true, status: data.status };
  });

export const backfillFeedbackToSheet = createServerFn({ method: "POST" })
  .validator((data: unknown) => BackfillFeedbackSchema.parse(data))
  .handler(async ({ data }) => {
    if (!adminAuth || !adminDb) {
      throw new Error("Firebase Admin is not configured on the server.");
    }

    const token = await adminAuth.verifyIdToken(data.idToken);
    const role = token.role as string | undefined;
    const tokenMessId = token.messId as string | undefined;

    const isPrivileged = role === "super-admin" || role === "nutritionist" || role === "technical";
    if (!isPrivileged && role !== "admin") {
      throw new Error("Unauthorized to backfill feedback ledger.");
    }

    const targetMessId = !isPrivileged ? tokenMessId : data.messId;
    const snap =
      targetMessId && targetMessId !== "all"
        ? await adminDb.collection("item_feedback").where("messId", "==", targetMessId).get()
        : await adminDb.collection("item_feedback").get();

    const sortedItems = snap.docs
      .map((doc) => {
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
      })
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
      .map((entry) => entry.payload);

    await syncComplaintsBatchToSheet(sortedItems);

    await adminDb.collection("admin_audit_logs").add({
      messId: targetMessId || "all",
      action: "Feedback Sheet Backfill",
      details: `Backfilled ${sortedItems.length} feedback entries to Google Sheet (oldest to newest).`,
      operatorRole: role || "admin",
      timestamp: new Date(),
    });

    return { success: true, total: sortedItems.length, synced: sortedItems.length, failed: 0 };
  });