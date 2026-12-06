import { useEffect, useState } from "react";
import { collection, getDocs, limit, query, where } from "firebase/firestore";
import { onAuthStateChanged } from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import { markFeedbackRead } from "@/lib/mark-feedback-read-action";
import type { StudentProfile } from "@/lib/messhub";

type ReplyItem = {
  id: string;
  source: "feedback" | "complaint";
  title: string;
  badge: string;
  originalText?: string;
  status: string;
  replyText?: string;
  repliedAt?: { toDate?: () => Date };
  replySeenByStudent?: boolean;
};

/** A reply counts as read automatically this long after the mess sent it. */
const AUTO_READ_MS = 72 * 60 * 60 * 1000;
const FEEDBACK_CACHE_TTL_MS = 3 * 60 * 1000;
const FRIENDLY_NETWORK_ERROR = "Network error. Please check your connection and try again.";

function repliedMillis(item: ReplyItem): number {
  return item.repliedAt?.toDate?.().getTime() ?? 0;
}

function isRead(item: ReplyItem): boolean {
  if (item.replySeenByStudent) return true;
  const sent = repliedMillis(item);
  return sent > 0 && Date.now() - sent >= AUTO_READ_MS;
}

export function MyFeedback({ profile }: { profile: StudentProfile }) {
  const [items, setItems] = useState<ReplyItem[]>([]);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("section") !== "my-feedback") return;
    window.setTimeout(
      () =>
        document
          .getElementById("my-feedback")
          ?.scrollIntoView({ behavior: "smooth", block: "start" }),
      150,
    );
  }, []);

  useEffect(() => {
    if (!db || !auth || !profile.email) return;
    const firestoreDb = db;
    const authService = auth;
    const studentEmail = profile.email.toLowerCase();
    const cacheKey = `vitmess.my_feedback.v1:${studentEmail}`;
    let cancelled = false;
    let signedIn = false;
    let lastFetchedAt = 0;

    // Instant local load so switching tabs/reloading costs 0 reads within TTL
    try {
      const cached = JSON.parse(localStorage.getItem(cacheKey) || "null");
      if (cached && Array.isArray(cached.items)) {
        setItems(
          cached.items.map((entry: any) => ({
            ...entry,
            repliedAt: entry.repliedAtMs
              ? { toDate: () => new Date(entry.repliedAtMs) }
              : undefined,
          })),
        );
        if (cached.expiresAt > Date.now()) {
          lastFetchedAt = cached.expiresAt - FEEDBACK_CACHE_TTL_MS;
        }
      }
    } catch {
      localStorage.removeItem(cacheKey);
    }

    const load = (force = false) => {
      if (!force && lastFetchedAt > 0 && Date.now() - lastFetchedAt < FEEDBACK_CACHE_TTL_MS) {
        return Promise.resolve();
      }
      lastFetchedAt = Date.now();

      return Promise.all([
        getDocs(
          query(
            collection(firestoreDb, "item_feedback"),
            where("studentEmail", "==", studentEmail),
            limit(30),
          ),
        ),
        getDocs(
          query(
            collection(firestoreDb, "complaints"),
            where("studentEmail", "==", studentEmail),
            limit(30),
          ),
        ),
      ])
        .then(([feedbackSnap, complaintSnap]) => {
          if (cancelled) return;

          const feedbackReplies: ReplyItem[] = feedbackSnap.docs
            .map((entry) => {
              const d = entry.data();
              return {
                id: entry.id,
                source: "feedback" as const,
                title: d.itemName || "Dish Feedback",
                badge: d.mealKey || "meal",
                originalText: d.comment,
                status: d.status || "unsolved",
                replyText: d.replyText,
                repliedAt: d.repliedAt,
                replySeenByStudent: d.replySeenByStudent,
              };
            })
            .filter((item) => typeof item.replyText === "string" && item.replyText.trim() !== "");

          const complaintReplies: ReplyItem[] = complaintSnap.docs
            .map((entry) => {
              const d = entry.data();
              return {
                id: entry.id,
                source: "complaint" as const,
                title: d.category || "Complaint",
                badge: "Complaint",
                originalText: d.message,
                status: d.status || "unsolved",
                replyText: d.replyText,
                repliedAt: d.repliedAt,
                replySeenByStudent: d.replySeenByStudent,
              };
            })
            .filter((item) => typeof item.replyText === "string" && item.replyText.trim() !== "");

          const combined = [...feedbackReplies, ...complaintReplies];
          combined.sort((a, b) => repliedMillis(b) - repliedMillis(a));
          const sliced = combined.slice(0, 20);
          setItems(sliced);
          setLoadError("");

          try {
            localStorage.setItem(
              cacheKey,
              JSON.stringify({
                expiresAt: Date.now() + FEEDBACK_CACHE_TTL_MS,
                items: sliced.map((entry) => ({
                  ...entry,
                  repliedAt: undefined,
                  repliedAtMs: repliedMillis(entry),
                })),
              }),
            );
          } catch {
            // Ignore storage quota errors
          }

          // Auto-mark replies older than 72h as read
          const expiredFeedbackIds = feedbackReplies
            .filter((item) => !item.replySeenByStudent && isRead(item))
            .map((item) => item.id);
          const expiredComplaintIds = complaintReplies
            .filter((item) => !item.replySeenByStudent && isRead(item))
            .map((item) => item.id);

          const user = authService.currentUser;
          if ((expiredFeedbackIds.length > 0 || expiredComplaintIds.length > 0) && user?.email) {
            void user
              .getIdToken()
              .then((idToken) =>
                markFeedbackRead({
                  data: {
                    idToken,
                    feedbackIds: expiredFeedbackIds,
                    complaintIds: expiredComplaintIds,
                  } as any,
                }),
              )
              .catch(() => {});
          }
        })
        .catch((error: { code?: string }) => {
          console.warn("[My feedback] load unavailable", error?.code);
          if (cancelled) return;
          lastFetchedAt = 0;
          setLoadError(
            error?.code === "permission-denied"
              ? "Could not load your feedback. Please sign out and sign in again with your VIT Google account."
              : FRIENDLY_NETWORK_ERROR,
          );
        });
    };

    const stopAuthWatch = onAuthStateChanged(authService, (user) => {
      if (cancelled) return;
      if (user?.email) {
        signedIn = true;
        setLoadError("");
        void load(false);
      } else {
        signedIn = false;
        setItems([]);
        setLoadError(
          user
            ? "This browser is currently signed in with a staff account (admin or super admin). Open the student app in a private window, or sign in with your VIT Google account."
            : "Please sign in with your VIT Google account to see replies from your mess.",
        );
      }
    });

    const onVisible = () => {
      if (document.visibilityState === "visible" && signedIn) void load(false);
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);

    return () => {
      cancelled = true;
      stopAuthWatch();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [profile.email]);

  async function markRead(item: ReplyItem) {
    if (isRead(item)) return;
    setActionError("");
    const user = auth?.currentUser;
    if (!user?.email) {
      setActionError("Please sign in with your VIT Google account to mark replies as read.");
      return;
    }

    setItems((current) =>
      current.map((entry) =>
        entry.id === item.id && entry.source === item.source
          ? { ...entry, replySeenByStudent: true }
          : entry,
      ),
    );

    try {
      await markFeedbackRead({
        data: {
          idToken: await user.getIdToken(),
          feedbackIds: item.source === "feedback" ? [item.id] : [],
          complaintIds: item.source === "complaint" ? [item.id] : [],
        } as any,
      });
    } catch (error) {
      console.warn("[My feedback] mark read failed", error);
      setItems((current) =>
        current.map((entry) =>
          entry.id === item.id && entry.source === item.source
            ? { ...entry, replySeenByStudent: false }
            : entry,
        ),
      );
      setActionError(FRIENDLY_NETWORK_ERROR);
    }
  }

  const unreadItems = items.filter((item) => !isRead(item));
  const unread = unreadItems.length;

  return (
    <section id="my-feedback" className="mt-8 px-5 scroll-mt-4">
      <div className="rounded-2xl border-2 border-[#B5DED4] bg-white p-5 shadow-sm">
        <h2 className="text-base font-black">
          My feedback &amp; reports{" "}
          {unread > 0 && (
            <span className="ml-1 rounded-full bg-[#007F86] px-2 py-0.5 text-[10px] text-white">
              {unread} new
            </span>
          )}
        </h2>
        {loadError && <p className="mt-2 text-xs font-bold text-red-600">{loadError}</p>}
        {actionError && <p className="mt-2 text-xs font-bold text-red-600">{actionError}</p>}
        <div className="mt-3 space-y-2">
          {unreadItems.length === 0 ? (
            <p className="text-xs text-[#193A40]/70">
              No new replies. When your mess replies to your feedback or complaints, it will appear
              here.
            </p>
          ) : (
            unreadItems.map((item) => (
              <article
                key={`${item.source}-${item.id}`}
                className="rounded-xl border border-[#B5DED4] p-3 text-xs"
              >
                <p className="font-bold">
                  {item.title}{" "}
                  <span
                    className={`uppercase text-[10px] px-1.5 py-0.5 rounded ${
                      item.source === "complaint" ? "bg-amber-100 text-amber-800" : "text-[#007F86]"
                    }`}
                  >
                    ({item.badge})
                  </span>
                </p>
                {item.originalText && (
                  <p className="mt-1 text-[#193A40]/70">“{item.originalText}”</p>
                )}
                <div className="mt-2 flex items-start justify-between gap-2 rounded-lg bg-[#E9F7F4] p-2">
                  <div>
                    <b>Mess reply:</b> {item.replyText}
                    {item.repliedAt?.toDate && (
                      <span className="ml-1 text-[10px] text-[#193A40]/60">
                        (
                        {item.repliedAt
                          .toDate()
                          .toLocaleString([], { dateStyle: "short", timeStyle: "short" })}
                        )
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void markRead(item)}
                    className="shrink-0 font-bold text-[#007F86] hover:underline cursor-pointer"
                  >
                    Mark as read
                  </button>
                </div>
              </article>
            ))
          )}
        </div>
      </div>
    </section>
  );
}