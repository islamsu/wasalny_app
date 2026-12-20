import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getPushTokens: vi.fn(),
  deletePushTokens: vi.fn(),
  recordNotificationEvent: vi.fn(),
  releaseNotificationEvent: vi.fn(),
}));
vi.mock("../server/db", () => db);

import { deadTokensFromTickets, sendPushToUser, sendPushToUserOnce } from "../server/push";

const tokens = [{ token: "ExponentPushToken[alive]" }, { token: "ExponentPushToken[dead]" }];

describe("push delivery", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    db.getPushTokens.mockResolvedValue(tokens);
    db.recordNotificationEvent.mockResolvedValue(true);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); Object.values(db).forEach((fn) => fn.mockReset()); });

  it("finds only tokens whose ticket says the device is not registered", () => {
    expect(deadTokensFromTickets(["a", "b", "c"], [{ status: "ok" }, { status: "error", details: { error: "DeviceNotRegistered" } }, { status: "error", details: { error: "MessageRateExceeded" } }])).toEqual(["b"]);
  });

  it("prunes unregistered device tokens after sending", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [{ status: "ok" }, { status: "error", details: { error: "DeviceNotRegistered" } }] }) }));
    const result = await sendPushToUser(7, { title: "t", body: "b" });
    expect(db.deletePushTokens).toHaveBeenCalledWith(["ExponentPushToken[dead]"]);
    expect(result).toMatchObject({ sent: 1, prunedTokens: 1 });
  });

  it("reports a push outage instead of throwing after the business write", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503 }));
    await expect(sendPushToUser(7, { title: "t", body: "b" })).resolves.toMatchObject({ sent: 0, failed: true });
  });

  it("releases the event key when delivery fails so a retried request can resend", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const result = await sendPushToUserOnce(7, "ride:1:status:active", "ride_status", { title: "t", body: "b" });
    expect(result).toMatchObject({ failed: true, deduplicated: false });
    expect(db.releaseNotificationEvent).toHaveBeenCalledWith("ride:1:status:active");
  });

  it("does not resend an event that was already delivered", async () => {
    db.recordNotificationEvent.mockResolvedValue(false);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(sendPushToUserOnce(7, "k", "t", { title: "t", body: "b" })).resolves.toMatchObject({ deduplicated: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
