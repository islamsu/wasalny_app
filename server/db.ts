import { desc, eq, gt, lt, and, inArray } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { randomUUID } from "node:crypto";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import { adminSettings, auditLogs, driverDocuments, driverProfiles, familyComplaints, familyViolations, favoriteDrivers, InsertUser, notificationEvents, pushTokens, rideOffers, rideRatings, rides, users } from "../drizzle/schema";
import { ENV } from "./_core/env";
import { mysqlConnectionOptions } from "./_core/mysql-config";
import { canSelectCarOffer, validateCarOfferInput } from "../shared/bidding";
import { storagePut } from "./storage";
import { assertDocumentContent } from "./_core/file-signature";
import { summarizeRatings } from "../shared/ratings";
import { assertActiveUser, assertRole, assertDriverOnboarding, assertDriverDocumentType, assertOperationalDriver, assertSensitiveAdmin } from "./_core/authorization";
import { businessTransaction, durableCommand } from "./business-transactions";
import { documentIsCurrent } from "../shared/business-policy";
import { REQUIRED_DRIVER_DOCUMENTS } from "./_core/authorization";

export const DISPATCH_RADIUS_KM = 5;
const LOCATION_STALE_AFTER_MS = 15 * 60 * 1000;
const ACTIVE_RIDE_STATUSES = ["accepted", "arriving", "active"] as const;

export function assertValidCoordinates(lat: number, lng: number) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) throw new Error("إحداثيات الموقع غير صالحة");
}

export function distanceKm(fromLat: number, fromLng: number, toLat: number, toLng: number) {
  const toRadians = (value: number) => (value * Math.PI) / 180;
  const earthRadiusKm = 6371;
  const latitudeDelta = toRadians(toLat - fromLat);
  const longitudeDelta = toRadians(toLng - fromLng);
  const a = Math.sin(latitudeDelta / 2) ** 2 + Math.cos(toRadians(fromLat)) * Math.cos(toRadians(toLat)) * Math.sin(longitudeDelta / 2) ** 2;
  return earthRadiusKm * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function isFreshLocation(updatedAt: Date | null) {
  return Boolean(updatedAt && updatedAt.getTime() >= Date.now() - LOCATION_STALE_AFTER_MS);
}

let _db: MySql2Database | null = null;
export async function getDb() { const tx = businessTransaction.getStore(); if (tx) return tx; if (!_db && ENV.databaseUrl) { _db = drizzle({ connection: mysqlConnectionOptions() }); } return _db; }

async function command<T>(actor: number, operation: string, input: { idempotencyKey?: string }, execute: () => Promise<T>) {
  const db = await getDb(); if (!db) throw new Error("Database not available");
  return durableCommand(db, actor, operation, input.idempotencyKey, input, execute);
}

function insertId(result: unknown): number { return Number((result as any)[0].insertId); }

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb(); if (!db) { console.warn("[Database] Cannot upsert user: database not available"); return; }
  const values: InsertUser = { openId: user.openId, name: user.name, email: user.email, phone: user.phone, loginMethod: user.loginMethod, role: "user", appRole: "family", lastSignedIn: user.lastSignedIn ?? new Date() };
  const updateSet: Record<string, unknown> = { lastSignedIn: values.lastSignedIn };
  for (const key of ["name", "email", "phone", "loginMethod"] as const) if (values[key] !== undefined) updateSet[key] = values[key];
  await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
}
export async function getUserByOpenId(openId: string) { const db = await getDb(); if (!db) return undefined; const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1); return result[0]; }
export async function getUserById(id: number) { const db = await getDb(); if (!db) return undefined; const result = await db.select().from(users).where(eq(users.id, id)).limit(1); return result[0]; }
export async function ensureDriverProfile(userId: number, vehicleType: "toktok" | "car" = "car") {
  assertDriverOnboarding(await getUserById(userId));
  const db = await getDb(); if (!db) throw new Error("Database not available");
  // Requires unique driverProfiles.userId (migration 0010). Concurrent requests
  // converge on the same row; the duplicate branch never resets reviewed state.
  await db.insert(driverProfiles).values({ userId, vehicleType, verificationStatus: "pending", verifiedAt: null, verifiedBy: null }).onDuplicateKeyUpdate({ set: { userId } });
  const profile = (await db.select().from(driverProfiles).where(eq(driverProfiles.userId, userId)).limit(1))[0];
  if (!profile) throw new Error("Driver profile could not be loaded after onboarding");
  return profile;
}

export async function assertDriverEligibility(userId: number, executor?: Pick<NonNullable<Awaited<ReturnType<typeof getDb>>>, "select">) {
  const db = executor ?? await getDb(); if (!db) throw new Error("Database not available");
  // All eligibility writers lock users -> profile -> documents in that order.
  // Locking reads avoid pre-lock repeatable-read snapshots.
  const locking = !!executor || !!businessTransaction.getStore();
  const userQuery = db.select().from(users).where(eq(users.id, userId));
  const user = (await (locking ? userQuery.for("update") : userQuery))[0];
  const profileQuery = db.select().from(driverProfiles).where(eq(driverProfiles.userId, userId));
  const profile = (await (locking ? profileQuery.for("update") : profileQuery))[0];
  const documentQuery = db.select().from(driverDocuments).where(eq(driverDocuments.userId, userId));
  const documents = await (locking ? documentQuery.for("update") : documentQuery);
  // Current policy requires subscription approval for both supported vehicle types.
  assertOperationalDriver(user, profile, documents);
}

async function eligibleDriverIds(ids: number[]) {
  const eligible = new Set<number>();
  for (const id of ids) {
    try { await assertDriverEligibility(id); eligible.add(id); }
    catch (error) {
      // Ineligible candidates are excluded; infrastructure failures must surface.
      if (!(error instanceof TRPCError) || error.code !== "FORBIDDEN") throw error;
    }
  }
  return eligible;
}
export async function updateDriverAvailability(input: { userId: number; isOnline: boolean; lat?: number; lng?: number }): Promise<typeof driverProfiles.$inferSelect> {
  if (!businessTransaction.getStore()) {
    const root = await getDb(); if (!root) throw new Error("Database not available");
    return root.transaction(tx => businessTransaction.run(tx, () => updateDriverAvailability(input)), { isolationLevel: "read committed" });
  }
  await assertDriverEligibility(input.userId);
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const profile = (await db.select().from(driverProfiles).where(eq(driverProfiles.userId, input.userId)).limit(1))[0];
  if (!profile) throw new Error("ملف السائق غير موجود");
  if (profile.accountStatus !== "active" || profile.subscriptionStatus !== "approved") throw new Error("السائق غير مؤهل للاتصال");
  const coordinatesProvided = input.lat !== undefined || input.lng !== undefined;
  if (coordinatesProvided && (input.lat === undefined || input.lng === undefined)) throw new Error("يجب إرسال خط العرض وخط الطول معاً");
  if (input.lat !== undefined && input.lng !== undefined) assertValidCoordinates(input.lat, input.lng);
  if (input.isOnline && input.lat === undefined && (profile.lastLat === null || profile.lastLng === null || !isFreshLocation(profile.lastLocationAt))) throw new Error("يجب تحديث الموقع الحالي قبل الاتصال");
  await db.update(driverProfiles).set({
    isOnline: input.isOnline,
    lastLat: input.lat ?? profile.lastLat,
    lastLng: input.lng ?? profile.lastLng,
    lastLocationAt: input.lat !== undefined ? new Date() : profile.lastLocationAt,
  }).where(eq(driverProfiles.userId, input.userId));
  return (await db.select().from(driverProfiles).where(eq(driverProfiles.userId, input.userId)).limit(1))[0];
}
export async function createRide(input: Omit<typeof rides.$inferInsert, "bookingCode"> & { idempotencyKey?: string }): Promise<typeof rides.$inferSelect> {
  assertRole(await getUserById(input.familyUserId), "family");
  if (!businessTransaction.getStore()) return command(input.familyUserId, "ride.create", input, () => createRide(input));
  const db = (await getDb())!;
  const { idempotencyKey, ...values } = input;
  const result = await db.insert(rides).values({ ...values, bookingCode: `WS-${randomUUID().replaceAll("-", "").slice(0, 28)}`, driverUserId: null, status: "requested", acceptedAt: null, completedAt: null });
  return (await db.select().from(rides).where(eq(rides.id, insertId(result))))[0];
}
export async function getRideForUser(id: number, userId: number) { const db = await getDb(); if (!db) return undefined; const result = await db.select().from(rides).where(and(eq(rides.id, id), eq(rides.familyUserId, userId))).limit(1); return result[0]; }
export async function getRideById(id: number) { const db = await getDb(); if (!db) return undefined; const result = await db.select().from(rides).where(eq(rides.id, id)).limit(1); return result[0]; }
export async function listFamilyRides(userId: number) { assertRole(await getUserById(userId), "family"); const db = await getDb(); if (!db) return []; return db.select().from(rides).where(eq(rides.familyUserId, userId)).orderBy(desc(rides.requestedAt)); }
export async function listNearbyDrivers(lat: number, lng: number, vehicleType?: "toktok" | "car") {
  assertValidCoordinates(lat, lng);
  const db = await getDb();
  if (!db) return [];
  const staleAfter = new Date(Date.now() - LOCATION_STALE_AFTER_MS);
  const latitudeDelta = DISPATCH_RADIUS_KM / 111;
  const longitudeDelta = DISPATCH_RADIUS_KM / Math.max(1, 111 * Math.cos((lat * Math.PI) / 180));
  const conditions = [
    eq(driverProfiles.isOnline, true),
    eq(driverProfiles.accountStatus, "active"),
    eq(driverProfiles.subscriptionStatus, "approved"),
    gt(driverProfiles.lastLat, lat - latitudeDelta),
    lt(driverProfiles.lastLat, lat + latitudeDelta),
    gt(driverProfiles.lastLng, lng - longitudeDelta),
    lt(driverProfiles.lastLng, lng + longitudeDelta),
    gt(driverProfiles.lastLocationAt, staleAfter),
  ];
  if (vehicleType) conditions.push(eq(driverProfiles.vehicleType, vehicleType));
  const candidates = await db.select().from(driverProfiles).where(and(...conditions));
  const eligible = await eligibleDriverIds(candidates.map((driver) => driver.userId));
  return candidates
    .filter((driver) => eligible.has(driver.userId))
    .filter((driver) => driver.lastLat !== null && driver.lastLng !== null && distanceKm(lat, lng, driver.lastLat, driver.lastLng) <= DISPATCH_RADIUS_KM)
    .map((driver) => ({ ...driver, distanceKm: distanceKm(lat, lng, driver.lastLat!, driver.lastLng!) }))
    .sort((a, b) => a.distanceKm - b.distanceKm);
}
export async function addFavoriteDriver(familyUserId: number, driverUserId: number) {
  assertRole(await getUserById(familyUserId), "family");
  await assertDriverEligibility(driverUserId);
  const db = await getDb(); if (!db) throw new Error("Database not available");
  await db.insert(favoriteDrivers).values({ familyUserId, driverUserId }).onDuplicateKeyUpdate({ set: { driverUserId } });
  return (await db.select().from(favoriteDrivers).where(and(eq(favoriteDrivers.familyUserId, familyUserId), eq(favoriteDrivers.driverUserId, driverUserId))).limit(1))[0];
}
export async function removeFavoriteDriver(familyUserId: number, driverUserId: number) { assertRole(await getUserById(familyUserId), "family"); const db = await getDb(); if (!db) throw new Error("Database not available"); await db.delete(favoriteDrivers).where(and(eq(favoriteDrivers.familyUserId, familyUserId), eq(favoriteDrivers.driverUserId, driverUserId))); return { success: true }; }
export async function listFavoriteDrivers(familyUserId: number) {
  assertRole(await getUserById(familyUserId), "family");
  const db = await getDb(); if (!db) return [];
  const candidates = await db.select({ favoriteId: favoriteDrivers.id, driverUserId: users.id, name: users.name, phone: users.phone, vehicleType: driverProfiles.vehicleType, accountStatus: driverProfiles.accountStatus, subscriptionStatus: driverProfiles.subscriptionStatus, isOnline: driverProfiles.isOnline, lastLat: driverProfiles.lastLat, lastLng: driverProfiles.lastLng }).from(favoriteDrivers).innerJoin(users, eq(users.id, favoriteDrivers.driverUserId)).innerJoin(driverProfiles, eq(driverProfiles.userId, favoriteDrivers.driverUserId)).where(eq(favoriteDrivers.familyUserId, familyUserId));
  const eligible = await eligibleDriverIds(candidates.map((driver) => driver.driverUserId));
  return candidates.filter((driver) => eligible.has(driver.driverUserId));
}
export async function listOpenCarRequests(driverUserId: number) {
  await assertDriverEligibility(driverUserId);
  const db = await getDb();
  if (!db) return [];
  const driver = (await db.select().from(driverProfiles).where(eq(driverProfiles.userId, driverUserId)).limit(1))[0];
  if (!driver || driver.vehicleType !== "car" || !driver.isOnline || driver.accountStatus !== "active" || driver.subscriptionStatus !== "approved" || driver.lastLat === null || driver.lastLng === null || !isFreshLocation(driver.lastLocationAt)) return [];
  const activeTrip = (await db.select({ id: rides.id }).from(rides).where(and(eq(rides.driverUserId, driverUserId), inArray(rides.status, ACTIVE_RIDE_STATUSES))).limit(1))[0];
  if (activeTrip) return [];
  const latitudeDelta = DISPATCH_RADIUS_KM / 111;
  const longitudeDelta = DISPATCH_RADIUS_KM / Math.max(1, 111 * Math.cos((driver.lastLat * Math.PI) / 180));
  const candidates = await db.select().from(rides).where(and(eq(rides.vehicleType, "car"), eq(rides.status, "requested"), gt(rides.pickupLat, driver.lastLat - latitudeDelta), lt(rides.pickupLat, driver.lastLat + latitudeDelta), gt(rides.pickupLng, driver.lastLng - longitudeDelta), lt(rides.pickupLng, driver.lastLng + longitudeDelta))).orderBy(desc(rides.requestedAt));
  return candidates.filter((ride) => distanceKm(driver.lastLat!, driver.lastLng!, ride.pickupLat, ride.pickupLng) <= DISPATCH_RADIUS_KM);
}
export async function createCarOffer(input: { rideId: number; driverUserId: number; offeredPrice: number; etaMinutes: number; idempotencyKey?: string }): Promise<typeof rideOffers.$inferSelect> {
  assertRole(await getUserById(input.driverUserId), "driver");
  if (!businessTransaction.getStore()) return command(input.driverUserId, "offer.create", input, () => createCarOffer(input));
  await assertDriverEligibility(input.driverUserId);
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  if (!validateCarOfferInput(input)) throw new Error("بيانات العرض غير صالحة");
  const driver = (await db.select().from(driverProfiles).where(and(eq(driverProfiles.userId, input.driverUserId), eq(driverProfiles.vehicleType, "car"), eq(driverProfiles.isOnline, true), eq(driverProfiles.accountStatus, "active"), eq(driverProfiles.subscriptionStatus, "approved"))).limit(1))[0];
  if (!driver || driver.lastLat === null || driver.lastLng === null || !isFreshLocation(driver.lastLocationAt)) throw new Error("السائق غير مؤهل لتقديم عرض");
  const activeTrip = (await db.select({ id: rides.id }).from(rides).where(and(eq(rides.driverUserId, input.driverUserId), inArray(rides.status, ACTIVE_RIDE_STATUSES))).limit(1))[0];
  if (activeTrip) throw new Error("لا يمكن تقديم عرض أثناء وجود رحلة نشطة");
  const ride = (await db.select().from(rides).where(eq(rides.id, input.rideId)).for("update").limit(1))[0];
  if (!ride || ride.vehicleType !== "car" || ride.status !== "requested") throw new Error("الرحلة غير متاحة للعروض");
  if (distanceKm(driver.lastLat, driver.lastLng, ride.pickupLat, ride.pickupLng) > DISPATCH_RADIUS_KM) throw new Error("الرحلة خارج نطاقك الحالي");
  const { idempotencyKey, ...values } = input;
  const result = await db.insert(rideOffers).values(values);
  return (await db.select().from(rideOffers).where(eq(rideOffers.id, insertId(result))).limit(1))[0];
}
export async function listRideOffers(rideId: number, familyUserId: number) {
  assertRole(await getUserById(familyUserId), "family");
  const db = await getDb();
  if (!db) return [];
  const ride = (await db.select().from(rides).where(and(eq(rides.id, rideId), eq(rides.familyUserId, familyUserId))).limit(1))[0];
  if (!ride) throw new Error("الرحلة غير موجودة");
  return db.select({
    id: rideOffers.id,
    rideId: rideOffers.rideId,
    driverUserId: rideOffers.driverUserId,
    offeredPrice: rideOffers.offeredPrice,
    etaMinutes: rideOffers.etaMinutes,
    status: rideOffers.status,
    driverName: users.name,
    vehicleNumber: driverProfiles.vehicleNumber,
    isOnline: driverProfiles.isOnline,
  }).from(rideOffers).innerJoin(users, eq(users.id, rideOffers.driverUserId)).innerJoin(driverProfiles, eq(driverProfiles.userId, rideOffers.driverUserId)).where(eq(rideOffers.rideId, rideId)).orderBy(desc(rideOffers.createdAt));
}
export async function selectCarOffer(input: { rideId: number; offerId: number; familyUserId: number; idempotencyKey?: string }): Promise<typeof rideOffers.$inferSelect> {
  assertRole(await getUserById(input.familyUserId), "family");
  if (!businessTransaction.getStore()) return command(input.familyUserId, "offer.select", input, () => selectCarOffer(input));
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  // Already inside the durable command transaction. Avoid savepoints: InnoDB
  // deadlock rollback removes them and can mask the retryable original error.
  return (async (tx: MySql2Database) => {
    const ride = (await tx.select().from(rides).where(and(eq(rides.id, input.rideId), eq(rides.familyUserId, input.familyUserId), eq(rides.status, "requested"))).for("update").limit(1))[0];
    if (!ride) throw new Error("تم اختيار سائق آخر أو لم تعد الرحلة متاحة");
    const offer = (await tx.select().from(rideOffers).where(and(eq(rideOffers.id, input.offerId), eq(rideOffers.rideId, input.rideId), eq(rideOffers.status, "pending"))).limit(1))[0];
    if (!offer || !canSelectCarOffer({ rideStatus: ride.status, offerStatus: offer.status })) throw new Error("العرض غير متاح");
    await assertDriverEligibility(offer.driverUserId, tx);
    const driver = (await tx.select().from(driverProfiles).where(and(eq(driverProfiles.userId, offer.driverUserId), eq(driverProfiles.vehicleType, "car"), eq(driverProfiles.isOnline, true), eq(driverProfiles.accountStatus, "active"), eq(driverProfiles.subscriptionStatus, "approved"))).for("update").limit(1))[0];
    if (!driver || driver.lastLat === null || driver.lastLng === null || !isFreshLocation(driver.lastLocationAt)) throw new Error("السائق لم يعد متاحاً");
    if (distanceKm(driver.lastLat, driver.lastLng, ride.pickupLat, ride.pickupLng) > DISPATCH_RADIUS_KM) throw new Error("السائق خارج نطاق الرحلة");
    const activeTrip = (await tx.select({ id: rides.id }).from(rides).where(and(eq(rides.driverUserId, offer.driverUserId), inArray(rides.status, ACTIVE_RIDE_STATUSES))).for("update").limit(1))[0];
    if (activeTrip) throw new Error("السائق مرتبط برحلة نشطة");
    const rideUpdate = await tx.update(rides).set({ driverUserId: offer.driverUserId, status: "accepted", acceptedAt: new Date() }).where(and(eq(rides.id, input.rideId), eq(rides.familyUserId, input.familyUserId), eq(rides.status, "requested")));
    if (Number((rideUpdate as any)[0].affectedRows ?? 0) !== 1) throw new Error("تم اختيار سائق آخر أو لم تعد الرحلة متاحة");
    await tx.update(rideOffers).set({ status: "rejected" }).where(and(eq(rideOffers.rideId, input.rideId), eq(rideOffers.status, "pending")));
    await tx.update(rideOffers).set({ status: "selected" }).where(eq(rideOffers.id, input.offerId));
    return (await tx.select().from(rideOffers).where(eq(rideOffers.id, input.offerId)).limit(1))[0];
  })(db);
}
export async function updateRideStatus(input: { id: number; status: "accepted" | "arriving" | "active" | "completed" | "cancelled"; actorUserId: number; idempotencyKey?: string }): Promise<typeof rides.$inferSelect> {
  const actor = await getUserById(input.actorUserId);
  assertActiveUser(actor);
  const actorRole = actor.appRole;
  if (actorRole === "admin") assertSensitiveAdmin(actor);
  if (!businessTransaction.getStore()) return command(input.actorUserId, `ride.${input.status}`, input, () => updateRideStatus(input));
  if (actorRole === "driver") await assertDriverEligibility(actor.id);
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const existing = (await db.select().from(rides).where(eq(rides.id, input.id)).for("update").limit(1))[0];
  if (!existing) throw new Error("الرحلة غير موجودة");
  if (actorRole === "family" && (existing.familyUserId !== actor.id || input.status !== "cancelled")) throw new TRPCError({ code: "FORBIDDEN", message: "Families may only cancel their own rides" });
  if (actorRole === "driver" && existing.driverUserId !== actor.id) throw new TRPCError({ code: "FORBIDDEN", message: "Ride is not assigned to this driver" });
  const transitions: Record<string, string[]> = { requested: ["cancelled"], accepted: ["arriving", "cancelled"], arriving: ["active", "cancelled"], active: ["completed", "cancelled"], completed: [], cancelled: [] };
  if (!transitions[existing.status]?.includes(input.status)) throw new Error("انتقال حالة الرحلة غير مسموح");
  await db.update(rides).set({ status: input.status, acceptedAt: input.status === "accepted" ? new Date() : undefined, completedAt: input.status === "completed" ? new Date() : undefined }).where(and(eq(rides.id, input.id), eq(rides.status, existing.status)));
  return (await db.select().from(rides).where(eq(rides.id, input.id)).limit(1))[0];
}
export async function createDriverDocument(input: { userId: number; documentType: string; fileName: string; mimeType: string; dataBase64: string; validFrom?: string; expiresAt?: string }) {
  assertDriverDocumentType(input.documentType);
  assertDriverOnboarding(await getUserById(input.userId));
  const validity = { documentType: input.documentType, validFrom: input.validFrom ? new Date(input.validFrom) : null, expiresAt: input.expiresAt ? new Date(input.expiresAt) : null };
  if (!documentIsCurrent(validity)) throw new TRPCError({ code: "BAD_REQUEST", message: "Supply actual current document validity dates; expiry is required for id/license/vehicle" });
  const db = await getDb(); if (!db) throw new Error("Database not available");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(input.documentType) || !input.fileName || input.fileName.length > 255 || /[\\/]/.test(input.fileName) || [".", ".."].includes(input.fileName)) throw new Error("Invalid document path");
  if (!input.dataBase64 || input.dataBase64.length > 15_000_000) throw new Error("ملف المستند غير صالح أو كبير جداً");
  // Upload is also a legitimate onboarding entry point for authenticated families.
  // Existing approved/rejected profiles are preserved by the atomic helper.
  const bytes = Buffer.from(input.dataBase64, "base64");
  assertDocumentContent(bytes, input.mimeType);
  await ensureDriverProfile(input.userId);
  // Immutable object keys prevent replacing an already-approved document's bytes.
  const uploaded = await storagePut(`drivers/${input.userId}/${input.documentType}/${randomUUID()}/${input.fileName}`, bytes, input.mimeType);
  await db.transaction(async tx => {
    const actor = (await tx.select().from(users).where(eq(users.id, input.userId)).for("update"))[0];
    assertDriverOnboarding(actor);
    await tx.select().from(driverProfiles).where(eq(driverProfiles.userId, input.userId)).for("update");
    await tx.insert(driverDocuments).values({ ...validity, userId: input.userId, fileName: input.fileName, mimeType: input.mimeType, storageKey: uploaded.key, storageUrl: uploaded.url, status: "pending", reviewedBy: null });
    await tx.update(driverProfiles).set({ isOnline: false }).where(eq(driverProfiles.userId, input.userId));
  });
  return (await db.select().from(driverDocuments).where(eq(driverDocuments.storageKey, uploaded.key)).limit(1))[0];
}
export async function listDriverDocuments(userId?: number, adminUserId?: number) {
  if (userId !== undefined) assertDriverOnboarding(await getUserById(userId));
  else assertRole(adminUserId === undefined ? undefined : await getUserById(adminUserId), "admin");
  const db = await getDb(); if (!db) return [];
  return userId !== undefined ? db.select().from(driverDocuments).where(eq(driverDocuments.userId, userId)).orderBy(desc(driverDocuments.createdAt)) : db.select().from(driverDocuments).orderBy(desc(driverDocuments.createdAt));
}
export async function getDriverDocumentByStorageKey(storageKey: string) { const db = await getDb(); if (!db) return undefined; return (await db.select().from(driverDocuments).where(eq(driverDocuments.storageKey, storageKey)).limit(1))[0]; }
export async function reviewDriverDocument(input: { documentId: number; status: "approved" | "rejected"; reviewReason: string; reviewedBy: number }) {
  assertSensitiveAdmin(await getUserById(input.reviewedBy));
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const existing = (await db.select().from(driverDocuments).where(eq(driverDocuments.id, input.documentId)).limit(1))[0]; if (!existing) throw new Error("المستند غير موجود");
  await db.update(driverDocuments).set({ status: input.status, reviewReason: input.reviewReason, reviewedBy: input.reviewedBy }).where(eq(driverDocuments.id, input.documentId));
  await db.insert(auditLogs).values({ actorUserId: input.reviewedBy, action: `driver_document_${input.status}`, entityType: "driver_document", entityId: String(input.documentId), beforeValue: JSON.stringify({ status: existing.status, reviewReason: existing.reviewReason }), afterValue: JSON.stringify({ status: input.status, reviewReason: input.reviewReason }), metadata: JSON.stringify({ userId: existing.userId, documentType: existing.documentType }) });
  return (await db.select().from(driverDocuments).where(eq(driverDocuments.id, input.documentId)).limit(1))[0];
}
export async function createRideRating(input: { rideId: number; familyUserId: number; rating: number; comment?: string | null; idempotencyKey?: string }): Promise<typeof rideRatings.$inferSelect> {
  assertRole(await getUserById(input.familyUserId), "family");
  if (!businessTransaction.getStore()) return command(input.familyUserId, "rating.create", input, () => createRideRating(input));
  const db = (await getDb())!;
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) throw new TRPCError({ code: "BAD_REQUEST", message: "Rating must be 1–5" });
  const ride = (await db.select().from(rides).where(and(eq(rides.id, input.rideId), eq(rides.familyUserId, input.familyUserId))).for("update"))[0];
  if (!ride || ride.status !== "completed" || !ride.driverUserId) throw new TRPCError({ code: "FORBIDDEN", message: "Only your completed assigned ride can be rated" });
  const result = await db.insert(rideRatings).values({ rideId: input.rideId, familyUserId: input.familyUserId, driverUserId: ride.driverUserId, rating: input.rating, comment: input.comment ?? null });
  return (await db.select().from(rideRatings).where(eq(rideRatings.id, insertId(result))))[0];
}

export async function getOnboarding(userId: number) {
  assertDriverOnboarding(await getUserById(userId));
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const profile = (await db.select().from(driverProfiles).where(eq(driverProfiles.userId, userId)))[0] ?? null;
  const documents = await listDriverDocuments(userId);
  return { profile, documents, submitted: !!profile?.onboardingSubmittedAt };
}

export async function submitOnboarding(userId: number, input: { vehicleType: "car" | "toktok"; vehicleNumber: string }) {
  assertDriverOnboarding(await getUserById(userId));
  await ensureDriverProfile(userId, input.vehicleType);
  const db = (await getDb())!;
  await db.transaction(async tx => {
    const actor = (await tx.select().from(users).where(eq(users.id, userId)).for("update"))[0];
    assertDriverOnboarding(actor);
    const profile = (await tx.select().from(driverProfiles).where(eq(driverProfiles.userId, userId)).for("update"))[0];
    if (profile.verificationStatus === "approved") throw new TRPCError({ code: "CONFLICT", message: "Approved profiles require administrator review to change" });
    const documents = await tx.select().from(driverDocuments).where(eq(driverDocuments.userId, userId)).orderBy(desc(driverDocuments.id)).for("update");
    for (const type of REQUIRED_DRIVER_DOCUMENTS) {
      const latest = documents.find(document => document.documentType === type);
      if (!latest || latest.status === "rejected" || !documentIsCurrent(latest)) throw new TRPCError({ code: "BAD_REQUEST", message: `Current document required: ${type}` });
    }
    await tx.update(driverProfiles).set({ vehicleType: input.vehicleType, vehicleNumber: input.vehicleNumber, onboardingSubmittedAt: new Date(), verificationStatus: "pending", accountStatus: "pending", isOnline: false }).where(eq(driverProfiles.userId, userId));
  });
  return getOnboarding(userId);
}

export async function recoverRides(userId: number, id?: number) {
  const actor = await getUserById(userId); assertActiveUser(actor);
  if (actor.appRole !== "family" && actor.appRole !== "driver") throw new TRPCError({ code: "FORBIDDEN" });
  const db = await getDb(); if (!db) throw new Error("Database not available");
  const owner = actor.appRole === "family" ? eq(rides.familyUserId, userId) : eq(rides.driverUserId, userId);
  const result = await db.select().from(rides).where(and(owner, id === undefined ? inArray(rides.status, ["requested", ...ACTIVE_RIDE_STATUSES]) : eq(rides.id, id))).orderBy(desc(rides.id));
  if (id !== undefined && !result.length) throw new TRPCError({ code: "NOT_FOUND", message: "Ride not found" });
  return result;
}
export async function listDriverRatings(driverUserId: number) { const db = await getDb(); if (!db) return []; return db.select().from(rideRatings).where(eq(rideRatings.driverUserId, driverUserId)).orderBy(desc(rideRatings.createdAt)); }
export async function getDriverRatingSummary(driverUserId: number) { const ratings = await listDriverRatings(driverUserId); const summary = summarizeRatings(ratings.map((item) => item.rating)); return { ...summary, ratings }; }
export async function recordNotificationEvent(input: { userId: number; eventKey: string; eventType: string; title: string; body: string; data?: Record<string, unknown> }) { const db = await getDb(); if (!db) return false; try { await db.insert(notificationEvents).values({ userId: input.userId, eventKey: input.eventKey, eventType: input.eventType, title: input.title, body: input.body, data: JSON.stringify(input.data ?? {}) }); return true; } catch (error) { if (String(error).toLowerCase().includes("duplicate")) return false; throw error; } }
export async function registerPushToken(input: typeof pushTokens.$inferInsert) { assertActiveUser(await getUserById(input.userId)); const db = await getDb(); if (!db) throw new Error("Database not available"); await db.insert(pushTokens).values(input).onDuplicateKeyUpdate({ set: { userId: input.userId, platform: input.platform, updatedAt: new Date() } }); }
export async function deletePushTokens(tokens: string[]) { if (!tokens.length) return; const db = await getDb(); if (!db) return; await db.delete(pushTokens).where(inArray(pushTokens.token, tokens)); }
export async function releaseNotificationEvent(eventKey: string) { const db = await getDb(); if (!db) return; await db.delete(notificationEvents).where(eq(notificationEvents.eventKey, eventKey)); }
export async function getPushTokens(userId: number) { const db = await getDb(); if (!db) return []; return db.select().from(pushTokens).where(eq(pushTokens.userId, userId)); }

export async function listAdminSettings(actorUserId?: number) { assertRole(actorUserId === undefined ? undefined : await getUserById(actorUserId), "admin"); const db = await getDb(); if (!db) return []; return db.select().from(adminSettings).orderBy(adminSettings.settingKey); }
export async function updateAdminSetting(input: { settingKey: string; settingValue: string; category: "pricing" | "permissions" | "subscription" | "notifications"; updatedBy: number }) {
  assertSensitiveAdmin(await getUserById(input.updatedBy));
  const db = await getDb(); if (!db) throw new Error("Database not available"); const existing = await db.select().from(adminSettings).where(eq(adminSettings.settingKey, input.settingKey)).limit(1); const beforeValue = existing[0]?.settingValue ?? null; if (existing[0]) await db.update(adminSettings).set({ settingValue: input.settingValue, category: input.category, updatedBy: input.updatedBy }).where(eq(adminSettings.settingKey, input.settingKey)); else await db.insert(adminSettings).values(input); await db.insert(auditLogs).values({ actorUserId: input.updatedBy, action: existing[0] ? "update" : "create", entityType: "admin_setting", entityId: input.settingKey, beforeValue, afterValue: input.settingValue, metadata: JSON.stringify({ category: input.category }) }); return (await db.select().from(adminSettings).where(eq(adminSettings.settingKey, input.settingKey)).limit(1))[0];
}
export async function listAdminAuditLogs(limit = 50, actorUserId?: number) { assertRole(actorUserId === undefined ? undefined : await getUserById(actorUserId), "admin"); const db = await getDb(); if (!db) return []; return db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(limit); }
export async function listNonDriverUsers(actorUserId?: number) { assertRole(actorUserId === undefined ? undefined : await getUserById(actorUserId), "admin"); const db = await getDb(); if (!db) return []; return db.select().from(users).where(eq(users.appRole, "family")).orderBy(desc(users.lastSignedIn)); }
export async function moderateNonDriverUser(input: { userId: number; status: "active" | "blocked" | "suspended_temp" | "suspended_permanent"; reason: string; suspendedUntil?: Date | null; moderatedBy: number }) {
  assertSensitiveAdmin(await getUserById(input.moderatedBy));
  const db = await getDb(); if (!db) throw new Error("Database not available"); const existing = await db.select().from(users).where(eq(users.id, input.userId)).limit(1); const user = existing[0]; if (!user || user.appRole !== "family") throw new Error("Non-driver user not found"); await db.update(users).set({ userStatus: input.status, moderationReason: input.reason, suspendedUntil: input.suspendedUntil ?? null, moderatedBy: input.moderatedBy }).where(eq(users.id, input.userId)); if (input.status !== "active") await db.insert(familyViolations).values({ familyUserId: input.userId, category: input.status === "blocked" ? "حظر" : input.status === "suspended_temp" ? "إيقاف مؤقت" : "إيقاف دائم", reason: input.reason, source: "admin_moderation", createdBy: input.moderatedBy }); await db.insert(auditLogs).values({ actorUserId: input.moderatedBy, action: input.status, entityType: "family_user", entityId: String(input.userId), beforeValue: JSON.stringify({ userStatus: user.userStatus, moderationReason: user.moderationReason }), afterValue: JSON.stringify({ userStatus: input.status, moderationReason: input.reason, suspendedUntil: input.suspendedUntil ?? null }), metadata: JSON.stringify({ userName: user.name, userPhone: user.phone }) }); return (await db.select().from(users).where(eq(users.id, input.userId)).limit(1))[0];
}
export async function createFamilyComplaint(input: { familyUserId: number; category: string; title: string; description: string; relatedRideId?: number | null }) {
  assertRole(await getUserById(input.familyUserId), "family");
  const db = await getDb(); if (!db) throw new Error("Database not available"); if (input.relatedRideId) { const ride = await getRideForUser(input.relatedRideId, input.familyUserId); if (!ride) throw new Error("لا يمكن ربط الشكوى بمشوار غير تابع للحساب"); } const result = await db.insert(familyComplaints).values(input); return (await db.select().from(familyComplaints).where(eq(familyComplaints.id, Number((result as any).insertId))).limit(1))[0];
}
export async function updateFamilyComplaint(input: { complaintId: number; status: "open" | "in_review" | "resolved" | "closed"; adminNotes: string; updatedBy: number }) {
  assertSensitiveAdmin(await getUserById(input.updatedBy));
  const db = await getDb(); if (!db) throw new Error("Database not available"); const existing = await db.select().from(familyComplaints).where(eq(familyComplaints.id, input.complaintId)).limit(1); const complaint = existing[0]; if (!complaint) throw new Error("Complaint not found"); await db.update(familyComplaints).set({ status: input.status, adminNotes: input.adminNotes }).where(eq(familyComplaints.id, input.complaintId)); await db.insert(auditLogs).values({ actorUserId: input.updatedBy, action: "update", entityType: "family_complaint", entityId: String(input.complaintId), beforeValue: JSON.stringify({ status: complaint.status, adminNotes: complaint.adminNotes }), afterValue: JSON.stringify({ status: input.status, adminNotes: input.adminNotes }), metadata: JSON.stringify({ title: complaint.title, familyUserId: complaint.familyUserId }) }); return (await db.select().from(familyComplaints).where(eq(familyComplaints.id, input.complaintId)).limit(1))[0];
}
export async function getFamilyGovernanceHistory(userId: number, actorUserId?: number) {
  assertRole(actorUserId === undefined ? undefined : await getUserById(actorUserId), "admin");
  const db = await getDb(); if (!db) return { violations: [], complaints: [], rides: [] }; const [violations, complaints, familyRides] = await Promise.all([db.select().from(familyViolations).where(eq(familyViolations.familyUserId, userId)).orderBy(desc(familyViolations.createdAt)), db.select().from(familyComplaints).where(eq(familyComplaints.familyUserId, userId)).orderBy(desc(familyComplaints.createdAt)), db.select().from(rides).where(eq(rides.familyUserId, userId)).orderBy(desc(rides.requestedAt))]); return { violations, complaints, rides: familyRides };
}
