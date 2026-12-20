import { deletePushTokens, getPushTokens, recordNotificationEvent, releaseNotificationEvent } from "./db";

type PushPayload = { title: string; body: string; data?: Record<string, unknown> };
type PushTicket = { status?: string; details?: { error?: string } };
export type PushResult = { sent: number; tickets: unknown[]; failed?: boolean; prunedTokens?: number };

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

/** Expo returns one ticket per message, in order. Tokens whose ticket says the
 * device is no longer registered will never deliver again, so they are removed. */
export function deadTokensFromTickets(tokens: string[], tickets: unknown[]): string[] {
  return tokens.filter((_token, index) => {
    const ticket = tickets[index] as PushTicket | undefined;
    return ticket?.status === "error" && ticket.details?.error === "DeviceNotRegistered";
  });
}

async function deliver(userId: number, payload: PushPayload): Promise<PushResult> {
  const tokens = await getPushTokens(userId);
  if (!tokens.length) return { sent: 0, tickets: [] };
  const messages = tokens.map((token) => ({ to: token.token, sound: "default", title: payload.title, body: payload.body, data: payload.data ?? {} }));
  const response = await fetch(EXPO_PUSH_URL, { method: "POST", headers: { Accept: "application/json", "Accept-encoding": "gzip, deflate", "Content-Type": "application/json" }, body: JSON.stringify(messages) });
  if (!response.ok) throw new Error(`Expo Push Service returned ${response.status}`);
  const result = await response.json() as { data?: unknown[] };
  const tickets = result.data ?? [];
  const dead = deadTokensFromTickets(messages.map((message) => message.to), tickets);
  if (dead.length) await deletePushTokens(dead);
  return { sent: messages.length - dead.length, tickets, prunedTokens: dead.length };
}

/** Notifications are sent after the business write has committed. A push outage
 * must not turn a saved ride, offer or rating into an error for the caller, so
 * delivery failures are reported in the result instead of being thrown. */
export async function sendPushToUser(userId: number, payload: PushPayload): Promise<PushResult> {
  try {
    return await deliver(userId, payload);
  } catch (error) {
    console.warn("[push] delivery failed:", error instanceof Error ? error.message : "unknown error");
    return { sent: 0, tickets: [], failed: true };
  }
}

export async function sendPushToUserOnce(userId: number, eventKey: string, eventType: string, payload: PushPayload): Promise<PushResult & { deduplicated: boolean }> {
  try {
    const tokens = await getPushTokens(userId);
    if (!tokens.length) return { sent: 0, tickets: [], deduplicated: false };
    const recorded = await recordNotificationEvent({ userId, eventKey, eventType, title: payload.title, body: payload.body, data: payload.data });
    if (!recorded) return { sent: 0, tickets: [], deduplicated: true };
    const result = await sendPushToUser(userId, payload);
    // Free the event key so a retried request (same idempotency key) can deliver it.
    if (result.failed) await releaseNotificationEvent(eventKey);
    return { ...result, deduplicated: false };
  } catch (error) {
    console.warn("[push] notification bookkeeping failed:", error instanceof Error ? error.message : "unknown error");
    return { sent: 0, tickets: [], failed: true, deduplicated: false };
  }
}
