import { readFamilyResponse, readFamilyTripResponse, readFamilyCommandResult } from '../../../../packages/shared/src/family.mjs';
import type { FamilyAction } from '../../../../packages/shared/src/family.mjs';
import { createRealtimeClient } from '../../../../packages/shared/src/realtime-client.mjs';
import { readContacts, readSafety, readSafetyResult } from '../safety/contracts.ts';
import { readPayment, readReceipt, readEarnings } from '../payments/contracts.ts';
import { readCheckoutPaymentResponse } from '../../../../packages/shared/src/checkout-payments.mjs';
import type { CheckoutPaymentKind } from '../../../../packages/shared/src/checkout-payments.mjs';
import { readDeliveryUpdate, readDeliveryUpdates, readDeliveryUpdateTarget } from '../../../../packages/shared/src/delivery-updates.mjs';
import type { DeliveryUpdateKind } from '../../../../packages/shared/src/delivery-updates.mjs';
import { readTracking, readTrackingResult } from '../tracking/contracts.ts';
import type { Tracking, TrackingResult, LocationShare } from '../tracking/contracts.ts';
import type { BackgroundGrant, TrackingKind, BackgroundConnection } from '../tracking/background-contracts.ts';
import { readFoodTracking, readFoodTrackingResult } from '../../../../packages/shared/src/food-tracking.mjs';
import type { FoodLocationShare } from '../../../../packages/shared/src/food-tracking.mjs';
import { readVehicleCheck,readVehicleChecks } from '../../../../packages/shared/src/vehicle-checks.mjs';
import type { VehiclePhoto } from '../../../../packages/shared/src/vehicle-checks.mjs';
import { envelope, parseAccount, parseSignIn, parseActivity, parseDevices, parseOnboarding, parseEmailStatus } from '../../../../packages/shared/src/mobile-contracts.mjs';
import type { VehicleCategoryId } from '../../../../packages/shared/src/vehicle-categories.mjs';
import type { Account, Credentials, DriverCommands, DriverDetails, Mode, SignIn } from '../../../../packages/shared/src/mobile-contracts.mjs';
import { parseBooking, parsePlaces, parsePreview, parseBookingRide } from '../../../../packages/shared/src/mobile-booking.mjs';
import { parseJourney, parseWork, parseAvailability, parseDeclinedOffer, parseThread, parseSentMessage, parseReadMessages, parseNotifications, parseNotificationTarget } from '../../../../packages/shared/src/mobile-journeys.mjs';
import type { JourneyAction, JourneyData, OnlineData, Position } from '../../../../packages/shared/src/mobile-journeys.mjs';
import type { Place, RequestData } from '../../../../packages/shared/src/mobile-booking.mjs';
import { readKemmySetup } from '../kemmy/contracts.ts';
import { callsView,callResult,callMedia } from '../calls/contracts.ts';

export interface Vault { read(): Promise<string | null>; write(value: string): Promise<void>; clear(): Promise<void> }
export interface SavedSession { origin: string; refreshToken: string; sessionId: string; previewAccess: string }
export interface MobileHeartbeat { platform:'ios'|'android'; appVersion:string; nativeBuild:number; easBuildId:string|null; buildProfile:string|null; gitCommit:string|null; osVersion:string;
  locationPermission:'granted'|'denied'|'unknown'; backgroundLocationPermission:'granted'|'denied'|'unknown'; notificationPermission:'granted'|'denied'|'unknown' }
export class ApiError extends Error {
  code: string; status: number;
  constructor(message: string, code = 'NETWORK', status = 0) { super(message); this.code = code; this.status = status; }
}
export function apiOrigin(value: string, development = false): string {
  const u = new URL(value);
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/' ||
    !(u.protocol === 'https:' || (development && u.protocol === 'http:' && ['localhost','127.0.0.1'].includes(u.hostname)))) {
    throw new Error('Configure one HTTPS API origin. Local simulators may use localhost in development.');
  }
  return u.origin;
}
export function previewHeader(name: string, key: string): string {
  if (!name && !key) return '';
  if (!/^[a-z0-9_-]{3,40}$/.test(name) || !/^[a-f0-9]{64}$/.test(key)) throw new Error('Enter the preview name and 64-character access key supplied to you.');
  return `Basic ${btoa(`${name}:${key}`)}`;
}
const changed = () => new ApiError('Your account changed. Try again.', 'SESSION_CHANGED');

/** Refresh credentials live only in the injected secure vault; access stays in memory. */
export class MobileClient {
  readonly origin: string;
  private vault: Vault;
  private fetchImpl: typeof fetch;
  private credentials: Credentials | null = null;
  private saved: SavedSession | null = null;
  private user: Account | null = null;
  private epoch = 0;
  private refreshPromise: Promise<void> | null = null;
  private storageQueue: Promise<void> = Promise.resolve();
  private listeners = new Set<(user: Account | null) => void>();
  private changeListeners = new Set<() => void | Promise<unknown>>();
  private updates = createRealtimeClient({
    read: async (cursor, signal) => {
      const value = await this.request(`/events?cursor=${cursor}&wait=25000`, undefined, undefined, signal);
      if (typeof value.cursor !== 'string' || typeof value.changed !== 'boolean') throw new ApiError('Invalid update response.', 'INVALID_RESPONSE');
      return { cursor: value.cursor, changed: value.changed };
    },
    refresh: async () => { await Promise.all([...this.changeListeners].map(listener => listener())); },
  });
  subscribeChanges(listener: () => void | Promise<unknown>) { this.changeListeners.add(listener); return () => { this.changeListeners.delete(listener); }; }
  resumeUpdates() { if (this.user) this.updates.resume(); }
  pauseUpdates() { this.updates.pause(); }
  constructor({ origin, vault, fetchImpl = fetch, development = false }: { origin: string; vault: Vault; fetchImpl?: typeof fetch; development?: boolean }) {
    this.origin = apiOrigin(origin, development); this.vault = vault; this.fetchImpl = fetchImpl;
  }
  subscribe(listener: (user: Account | null) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  account() { return this.user; }
  backgroundConnection(): BackgroundConnection { return { origin: this.origin, previewAccess: this.saved?.previewAccess ?? '' }; }
  private publish(user: Account | null) { if (this.user?.id !== user?.id) this.updates.reset(); this.user = user; for (const listener of this.listeners) listener(user); }
  private store(run: () => Promise<void>) {
    const job = this.storageQueue.catch(() => {}).then(run); this.storageQueue = job; return job;
  }
  private async forget(epoch: number) {
    if (epoch !== this.epoch) return;
    ++this.epoch; this.credentials = null; this.saved = null; this.publish(null);
    await this.store(() => this.vault.clear());
  }
  private async send(path: string, { data, token, preview = this.saved?.previewAccess ?? '', key, signal }: { data?: unknown; token?: string; preview?: string; key?: string; signal?: AbortSignal } = {}) {
    if (!/^\/[a-z0-9/?=&_-]+$/i.test(path)) throw new Error('Invalid mobile API path.');
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), path.startsWith('/events?') ? 30_000 : ['/driver/application/upload', '/driver/application/face-check'].includes(path) ? 45_000 : path.startsWith('/vehicle-checks/') || /^\/eats\/stores\/[a-f0-9-]{36}\/(?:photo|assets|menu)$/.test(path) ? 35_000 : 12_000);
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      const response = await this.fetchImpl(`${this.origin}/api/mobile/v1${path}`, { method: data === undefined ? 'GET' : 'POST',
        credentials: 'omit', redirect: 'error', signal: controller.signal,
        headers: { Accept: 'application/json', ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(preview ? { 'X-Taxi-Ai-Preview-Access': preview } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}) }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
      const body = await response.json();
      if (!response.ok) throw new ApiError(body?.error?.message ?? 'Taxi Ai could not complete this request.', body?.error?.code ?? 'REQUEST_FAILED', response.status);
      return envelope(body);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('Connection interrupted. Check your connection and try again.');
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); }
  }
  private async adopt(result: SignIn, epoch: number, preview: string) {
    if (epoch !== this.epoch) {
      await this.send('/auth/logout', { data: { refreshToken: result.credentials.refreshToken }, preview }).catch(() => {}); throw changed();
    }
    const saved: SavedSession = { origin: this.origin, refreshToken: result.credentials.refreshToken, sessionId: result.credentials.sessionId, previewAccess: preview };
    try { await this.store(async () => { if (epoch === this.epoch) await this.vault.write(JSON.stringify(saved)); }); }
    catch {
      await this.send('/auth/logout', { data: { refreshToken: saved.refreshToken }, preview }).catch(() => {});
      await this.forget(epoch).catch(() => {});
      throw new ApiError('Secure storage is unavailable. Unlock this phone and sign in again.', 'SECURE_STORAGE');
    }
    if (epoch !== this.epoch) {
      await this.send('/auth/logout', { data: { refreshToken: saved.refreshToken }, preview }).catch(() => {}); throw changed();
    }
    this.saved = saved; this.credentials = result.credentials; this.publish(result.user);
  }
  async login(email: string, password: string, deviceName: string, preview = '') {
    const epoch = ++this.epoch;
    this.credentials = null; this.saved = null; this.publish(null);
    await this.store(() => this.vault.clear());
    const result = parseSignIn(await this.send('/auth/login', { data: { email, password, deviceName }, preview }));
    await this.adopt(result, epoch, preview);
  }
  async register(name: string, email: string, password: string, deviceName: string,
    intentOrPreview: 'customer' | 'driver' | 'eats_seller' | string = 'customer', preview = '') {
    const intent = ['customer','driver','eats_seller'].includes(intentOrPreview) ? intentOrPreview as 'customer' | 'driver' | 'eats_seller' : 'customer';
    if (intentOrPreview !== intent) preview = intentOrPreview;
    const epoch = ++this.epoch;
    this.credentials = null; this.saved = null; this.publish(null);
    await this.store(() => this.vault.clear());
    const result = parseSignIn(await this.send('/auth/register', { data: { name, email, password, deviceName, intent }, preview }));
    await this.adopt(result, epoch, preview); return result.user;
  }
  async googleLogin(deviceName: string, chooseIdentity: (challenge: { nonce: string; webClientId: string }) => Promise<string | null>,
    intentOrPreview: 'customer' | 'driver' | 'eats_seller' | string | null = null, preview = '') {
    const intent = intentOrPreview !== null && ['customer','driver','eats_seller'].includes(intentOrPreview)
      ? intentOrPreview as 'customer' | 'driver' | 'eats_seller' : null;
    if (intentOrPreview && intentOrPreview !== intent) preview = intentOrPreview;
    const epoch = ++this.epoch;
    this.credentials = null; this.saved = null; this.publish(null);
    await this.store(() => this.vault.clear());
    if (epoch !== this.epoch) throw changed();
    const challenge = await this.send('/auth/google/challenge', { data: intent ? { intent } : {}, preview });
    if (epoch !== this.epoch) throw changed();
    if (typeof challenge.challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge.challenge)
      || typeof challenge.nonce !== 'string' || !/^[a-f0-9]{64}$/.test(challenge.nonce)
      || typeof challenge.webClientId !== 'string' || !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(challenge.webClientId)) {
      throw new ApiError('Google sign-in returned an invalid challenge. Please try again.', 'INVALID_RESPONSE');
    }
    const idToken = await chooseIdentity({ nonce: challenge.nonce, webClientId: challenge.webClientId });
    if (epoch !== this.epoch) throw changed();
    if (idToken === null) return false;
    if (typeof idToken !== 'string' || idToken.length > 16_384) throw new ApiError('Google identity could not be read.', 'INVALID_RESPONSE');
    const result = parseSignIn(await this.send('/auth/google', { data: { challenge: challenge.challenge, idToken, deviceName }, preview }));
    await this.adopt(result, epoch, preview); return true;
  }
  async restore() {
    const epoch = this.epoch, raw = await this.vault.read();
    if (epoch !== this.epoch) throw changed();
    if (!raw) return;
    let value;
    try { value = JSON.parse(raw); } catch { await this.store(() => this.vault.clear()); return; }
    if (value?.origin !== this.origin || !/^[a-f0-9]{64}$/.test(value?.refreshToken ?? '') || typeof value?.sessionId !== 'string'
      || typeof value?.previewAccess !== 'string') { await this.store(() => this.vault.clear()); return; }
    this.saved = value; await this.refresh();
  }
  private async refresh() {
    if (this.refreshPromise) return this.refreshPromise;
    const saved = this.saved, epoch = this.epoch;
    if (!saved) throw new ApiError('Sign in again.', 'UNAUTHENTICATED', 401);
    const run = async () => {
      try {
        const result = parseSignIn(await this.send('/auth/refresh', { data: { refreshToken: saved.refreshToken }, preview: saved.previewAccess }));
        await this.adopt(result, epoch, saved.previewAccess);
      } catch (error) {
        if (epoch === this.epoch && error instanceof ApiError && error.code === 'UNAUTHENTICATED') {
          await this.forget(epoch);
        }
        throw error;
      }
    };
    this.refreshPromise = run();
    try { await this.refreshPromise; } finally { this.refreshPromise = null; }
  }
  private async request(path: string, data?: unknown, key?: string, signal?: AbortSignal) {
    const epoch = this.epoch;
    if (!this.credentials) await this.refresh();
    if (epoch !== this.epoch) throw changed();
    const token = this.credentials!.accessToken;
    let result;
    try { result = await this.send(path, { data, token, key, signal }); }
    catch (error) {
      if (epoch !== this.epoch) throw changed();
      if (!(error instanceof ApiError) || error.code !== 'UNAUTHENTICATED') throw error;
      if (this.credentials?.accessToken === token) await this.refresh();
      if (epoch !== this.epoch || !this.credentials) throw changed();
      try { result = await this.send(path, { data, token: this.credentials.accessToken, key, signal }); }
      catch (retryError) {
        if (retryError instanceof ApiError && retryError.code === 'UNAUTHENTICATED') await this.forget(epoch);
        throw retryError;
      }
    }
    if (epoch !== this.epoch) throw changed(); return result;
  }
  async session() { const epoch = this.epoch, body = await this.request('/session'); if (epoch !== this.epoch) throw changed(); const user = parseAccount(body.user); this.publish(user); return user; }
  async deviceHealth(data:MobileHeartbeat) { const result=await this.request('/device/heartbeat',data); if(result.recorded!==true)throw new ApiError('Invalid device heartbeat response.','INVALID_RESPONSE'); }
  async activity(mode: Mode, before?: string | null) { return parseActivity(await this.request(`/activity?mode=${mode}${before ? `&before=${encodeURIComponent(before)}` : ''}`), mode); }
  async booking() { return parseBooking(await this.request('/booking')); }
  async searchPlaces(query: string) { return parsePlaces(await this.request('/booking/search', { query })); }
  async routePreview(pickup: Place, destination: Place, key: string, vehicleCategory: VehicleCategoryId = 'standard') {
    const point = ({ name, lat, lng }: Place) => ({ name, lat, lng });
    return parsePreview(await this.request('/booking/quotes', { pickup: point(pickup), destination: point(destination), vehicleCategory }, key));
  }
  async samplePreview(pickupId: string, destinationId: string, vehicleCategory: VehicleCategoryId = 'standard') {
    return parsePreview(await this.request('/booking/sample', { pickupId, destinationId, vehicleCategory }));
  }
  async requestRide(data: RequestData, key: string) { return parseBookingRide(await this.request('/booking/requests', data, key)); }
  async bookingRide(id: string) { return parseBookingRide(await this.request(`/booking/requests/${id}`)); }
  async cancelRide(id: string, expectedVersion: number, key: string) {
    return parseBookingRide(await this.request(`/booking/requests/${id}/cancel`, { expectedVersion, reason: 'plans_changed' }, key));
  }
  async familyDashboard(signal?: AbortSignal) { return readFamilyResponse(await this.request('/family', undefined, undefined, signal)); }
  async familyTrip(shareId: string, signal?: AbortSignal) {
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(shareId)) throw new Error('Invalid family trip.');
    const result = readFamilyTripResponse(await this.request(`/family/trips/${shareId}`, undefined, undefined, signal));
    if (result.trip.shareId !== shareId) throw new ApiError('Family trip response does not match the selected trip.', 'INVALID_RESPONSE');
    return result;
  }
  async familyCommand(action: FamilyAction, data: Record<string, unknown>, key: string, signal?: AbortSignal) {
    if (!['invite', 'accept', 'decline', 'revoke-contact', 'share', 'stop-sharing', 'request-check-in', 'respond', 'acknowledge'].includes(action)) throw new Error('Invalid family action.');
    return readFamilyCommandResult(await this.request(`/family/${action}`, data, key, signal));
  }
  async safetyMonitoring(id:string) { return this.request(`/safety-monitoring/rides/${id}`); }
  async safetyMonitoringCommand(id:string,action:string,data:unknown,key:string) { return this.request(`/safety-monitoring/rides/${id}/${action}`,data,key); }
  async safetyContacts() { return readContacts(await this.request('/safety/contacts')); }
  async vehicleChecks(id:string) { return readVehicleChecks(await this.request(`/vehicle-checks/rides/${id}`),id); }
  async checkVehicle(id:string,data:{image:VehiclePhoto;consentVersion:string},key:string) {
    const body=await this.request(`/vehicle-checks/rides/${id}`,data,key);return {check:readVehicleCheck(body.check,id)};
  }
  async tracking(id: string, clientId: string) { return readTracking(await this.request(`/tracking/rides/${id}?clientId=${clientId}`), id); }
  async startTracking(id: string, clientId: string, key: string) {
    return readTrackingResult(await this.request(`/tracking/rides/${id}/start?clientId=${clientId}`, {}, key), { rideId: id });
  }
  async stopTracking(id: string, clientId: string, key: string) {
    return readTrackingResult(await this.request(`/tracking/shares/${id}/stop?clientId=${clientId}`, {}, key), { shareId: id, stopped: true });
  }
  async trackingPosition(id: string, clientId: string, sequence: number, position: Position) {
    return readTrackingResult(await this.request(`/tracking/shares/${id}/position?clientId=${clientId}`, { sequence, ...position }), { shareId: id });
  }
  async foodTracking(id: string, clientId: string): Promise<Tracking> {
    const result = readFoodTracking(await this.request(`/eats/orders/${id}/tracking?clientId=${clientId}`), id);
    return { rideId: result.orderId, isDriver: result.isCourier, canShare: result.canShare, required: result.required,
      share: result.share ? foodShare(result.share) : null, serverNow: result.serverNow };
  }
  async startFoodTracking(id: string, clientId: string, key: string): Promise<TrackingResult> {
    const result = readFoodTrackingResult(await this.request(`/eats/orders/${id}/tracking/start?clientId=${clientId}`, {}, key), { orderId: id });
    return { ...result, share: foodShare(result.share) };
  }
  async stopFoodTracking(id: string, clientId: string, key: string): Promise<TrackingResult> {
    const result = readFoodTrackingResult(await this.request(`/eats/tracking/shares/${id}/stop?clientId=${clientId}`, {}, key), { shareId: id, stopped: true });
    return { ...result, share: foodShare(result.share) };
  }
  async foodTrackingPosition(id: string, clientId: string, sequence: number, position: Position): Promise<TrackingResult> {
    const result = readFoodTrackingResult(await this.request(`/eats/tracking/shares/${id}/position?clientId=${clientId}`, { sequence, ...position }), { shareId: id });
    return { ...result, share: foodShare(result.share) };
  }
  async enableBackgroundTracking(kind: TrackingKind, jobId: string, shareId: string, clientId: string, key: string): Promise<{ background: BackgroundGrant; serverNow: number }> {
    const result = await this.request('/tracking/background/start', { kind, jobId, shareId, clientId }, key);
    const v = result.background as Partial<BackgroundGrant> | undefined, now = result.serverNow;
    if (!v || typeof v.token !== 'string' || !/^[a-f0-9]{64}$/.test(v.token) || v.kind !== kind || v.jobId !== jobId
      || v.shareId !== shareId || v.clientId !== clientId || !Number.isSafeInteger(v.sequence) || v.sequence! < 0
      || !Number.isSafeInteger(v.expiresAt) || typeof now !== 'number' || v.expiresAt! <= now || v.expiresAt! > now + 12 * 60 * 60_000) {
      throw new ApiError('Background location permission could not be confirmed. Start sharing again.', 'INVALID_RESPONSE');
    }
    return { background: { token: v.token, kind, jobId, shareId, clientId, expiresAt: v.expiresAt!, sequence: v.sequence! }, serverNow: now };
  }
  async safetyTrip(id: string) { return readSafety(await this.request(`/safety/rides/${id}`)); }
  async safetyCommand(path: string, data: Record<string, unknown>, key: string) { return readSafetyResult(await this.request(`/safety/${path}`, data, key),path); }
  safetyLink(token: string) { if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid share link.'); return `${this.origin}/trip-share#${token}`; }
  async journey(id: string) { return parseJourney(await this.request(`/journeys/${id}`)); }
  async rateDriver(id: string, stars: number) { return parseJourney(await this.request(`/journeys/${id}/rating`, { stars })); }
  async payment(id: string) { return readPayment(await this.request(`/payments/rides/${id}`)); }
  async checkoutPayment(kind: CheckoutPaymentKind, targetId: string) {
    return readCheckoutPaymentResponse(await this.request(`/checkout-payments/${kind}/${targetId}`), { kind, targetId });
  }
  async checkoutPaymentCommand(kind: CheckoutPaymentKind, targetId: string, action: 'start' | 'refresh', expectedVersion: number, key: string, wallet?: 'apple_pay') {
    return readCheckoutPaymentResponse(await this.request(`/checkout-payments/${kind}/${targetId}/${action}`, { expectedVersion, ...(wallet ? {wallet} : {}) }, key), { kind, targetId });
  }
  async receipt(id: string) { return readReceipt(await this.request(`/payments/rides/${id}/receipt`)); }
  async paymentCommand(id: string, action: 'start' | 'simulate', expectedVersion: number, key: string, attemptId?: string, outcome?: 'success' | 'failure') {
    const path = action === 'start' ? `/payments/rides/${id}/start` : `/payments/rides/${id}/attempts/${attemptId}/simulate`;
    return readPayment(await this.request(path, { expectedVersion, ...(action === 'simulate' ? { outcome } : {}) }, key));
  }
  async earnings(before?: string | null) { return readEarnings(await this.request(`/driver/earnings${before ? `?before=${before}` : ''}`)); }
  async journeyCommand(id: string, action: JourneyAction, data: JourneyData, key: string) { return parseJourney(await this.request(`/journeys/${id}/${action}`,data,key)); }
  async work(clientId: string) { return parseWork(await this.request(`/work?clientId=${clientId}`)); }
  async declineOffer(id: string, key: string) { return parseDeclinedOffer(await this.request(`/work/offers/${id}/decline`,{},key)); }
  async online(clientId: string, data: OnlineData, key: string) { return parseAvailability(await this.request(`/work/online?clientId=${clientId}`,data,key)); }
  async offline(clientId: string, id: string, key: string) { return parseAvailability(await this.request(`/work/${id}/offline?clientId=${clientId}`,{},key)); }
  async heartbeat(clientId: string, id: string, sequence: number, position?: Position) { return parseAvailability(await this.request(`/work/${id}/heartbeat?clientId=${clientId}`,{ sequence,...(position ? { position } : {}) })); }
  async thread(id: string, after = 0) { return parseThread(await this.request(`/journeys/${id}/chat?after=${after}`)); }
  async sendMessage(id: string, body: string, key: string) { return parseSentMessage(await this.request(`/journeys/${id}/chat/messages`,{ body },key)); }
  async readMessages(id: string, throughSequence: number) { return parseReadMessages(await this.request(`/journeys/${id}/chat/read`,{ throughSequence })); }
  async reportMessage(id: string, messageId: string, reason: string) { return this.request(`/journeys/${id}/chat/messages/${messageId}/report`,{ reason }); }
  async notifications(before?: number | null) { return parseNotifications(await this.request(`/notifications${before ? `?before=${before}` : ''}`)); }
  async deliveryUpdates(before?: string | null, signal?: AbortSignal) { return readDeliveryUpdates(await this.request(`/delivery-updates${before ? `?before=${before}` : ''}`, undefined, undefined, signal)); }
  async deliveryUpdate(kind: DeliveryUpdateKind, targetId: string, signal?: AbortSignal) { return readDeliveryUpdate(await this.request(`/delivery-updates/${kind}/${targetId}`, undefined, undefined, signal), { kind, targetId }); }
  async openDeliveryUpdate(id: string, signal?: AbortSignal) { return readDeliveryUpdateTarget(await this.request(`/delivery-updates/${id}/open`, {}, undefined, signal)); }
  async openNotification(id: number) { return parseNotificationTarget(await this.request(`/notifications/${id}/open`,{})); }
  async readNotification(id: number) { return this.request(`/notifications/${id}/read`,{}); }
  async readAnnouncement(id: string) { return this.request(`/announcements/${id}/read`,{}); }
  async calls() { return callsView(await this.request('/calls')); }
  async startCall(rideId:string,key:string) { return callResult(await this.request(`/rides/${rideId}/calls`,{},key)); }
  async callMedia(id:string) { return callMedia(await this.request(`/calls/${id}/media`)); }
  async callCommand(id:string,action:'accept'|'decline'|'end'|'signal',data:unknown,key:string) { return callResult(await this.request(`/calls/${id}/${action}`,data,key)); }
  async callPulse(id:string,connected:boolean) { const body:any=await this.request(`/calls/${id}/pulse`,{connected}); return body.call; }
  async registerPush(token: string, projectId: string) { return this.request('/notifications/push',{ token,projectId }); }
  async disablePush() { return this.request('/notifications/push/disable',{}); }
  private ownApplication(body: unknown) {
    const application = parseOnboarding(body);
    if (application.driverId !== this.user?.id) throw changed();
    return application;
  }
  async application(signal?: AbortSignal) { return this.ownApplication(await this.request('/driver/onboarding', undefined, undefined, signal)); }
  async applicationCommand<A extends keyof DriverCommands>(action: A, data: DriverCommands[A], key: string) {
    return this.ownApplication(await this.request(`/driver/application/${action}`, data, key));
  }
  async devices() { return parseDevices(await this.request('/devices')); }
  async eats(path: string, data?: unknown, key?: string) {
    if (!path.startsWith('/eats/')) throw new Error('Use an Eats API path.');
    return this.request(path, data, key);
  }
  eatsImageSource(id: string, version: number) {
    if (!/^[a-f0-9-]{36}$/.test(id) || !Number.isSafeInteger(version) || version < 1) throw new Error('Invalid food photo.');
    return { uri: `${this.origin}/api/mobile/v1/eats/images/${id}?v=${version}`,
      headers: { ...(this.credentials ? { Authorization: `Bearer ${this.credentials.accessToken}` } : {}),
        ...(this.saved?.previewAccess ? { 'X-Taxi-Ai-Preview-Access': this.saved.previewAccess } : {}) } };
  }
  async guestRides(path: string, data?: unknown, key?: string) {
    if (!path.startsWith('/guest-rides/')) throw new Error('Use a guest ride API path.');
    return this.request(path, data, key);
  }
  async parcels(path: string, data?: unknown, key?: string, signal?: AbortSignal) {
    if (!/^\/parcels\/(?:received(?:\/[a-f0-9-]{36})?|accept|[a-f0-9-]{36}\/(?:invitation|link|revoke|operations))$/.test(path)) throw new Error('Invalid parcel API path.');
    return this.request(path, data, key, signal);
  }
  async kemmySetup() { return readKemmySetup(await this.request('/account/kemmy-setup')); }
  async updateKemmySetup(action: string, value?: string) { return readKemmySetup(await this.request('/account/kemmy-setup', { action, ...(value === undefined ? {} : { value }) })); }
  async emailStatus() { return parseEmailStatus(await this.request('/account/email')); }
  private accepted(body: Record<string, unknown>) {
    if (body.accepted !== true) throw new ApiError('Taxi Ai returned an incompatible response. Try again later.', 'INVALID_RESPONSE');
  }
  async requestVerification() { this.accepted(await this.request('/account/email/request', {})); }
  async requestPasswordReset(email: string, preview = '') {
    const epoch = this.epoch;
    const result = await this.send('/auth/password/request', { data: { email }, preview });
    if (epoch !== this.epoch) throw changed();
    this.accepted(result);
  }
  async revoke(id: string) { return this.request(`/devices/${id}/revoke`, {}); }
  async addDriver(vehicle: DriverDetails['vehicle'], key: string) {
    const epoch = this.epoch, body = await this.request('/account/driver-profile', { vehicle }, key); if (epoch !== this.epoch) throw changed(); const user = parseAccount(body.user); this.publish(user); return user;
  }
  async deleteDriver(expectedVersion: number, confirmation: string, key: string) {
    const epoch = this.epoch, accountId = this.user?.id;
    const body = await this.request('/account/driver-profile/delete', { expectedVersion, confirmation }, key);
    if (epoch !== this.epoch) throw changed();
    const user = parseAccount(body.user);
    if (user.id !== accountId) throw changed();
    this.publish(user);
    return user;
  }
  async logout(): Promise<string | null> {
    const saved = this.saved; ++this.epoch; this.credentials = null; this.saved = null; this.publish(null);
    let warning: string | null = null;
    // Delete local credentials even if the network is unavailable.
    try { await this.store(() => this.vault.clear()); }
    catch { warning = 'This phone could not clear secure storage. Revoke this device from your web account.'; }
    if (saved) try { await this.send('/auth/logout', { data: { refreshToken: saved.refreshToken }, preview: saved.previewAccess }); }
    catch { warning = 'Signed out here. Server confirmation failed; revoke this device from your web account.'; }
    return warning;
  }
}

function foodShare(value: FoodLocationShare): LocationShare { const { orderId, ...rest } = value; return { ...rest, rideId: orderId }; }

/** Headless transport has no account vault or refresh path; its credential only publishes/stops an existing job. */
export function createBackgroundTrackingApi({ origin, previewAccess = '', development = false, fetchImpl = fetch }:
  BackgroundConnection & { development?: boolean; fetchImpl?: typeof fetch }) {
  const base = apiOrigin(origin, development);
  async function send(action: 'position' | 'stop', token: string, data: unknown) {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new ApiError('Background location access has ended.', 'UNAUTHENTICATED', 401);
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 12_000);
    try {
      const response = await fetchImpl(`${base}/api/mobile/v1/tracking/background/${action}`, {
        method: 'POST', credentials: 'omit', redirect: 'error', signal: abort.signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
          ...(previewAccess ? { 'X-Taxi-Ai-Preview-Access': previewAccess } : {}) }, body: JSON.stringify(data),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const header = response.headers.get('Retry-After');
        const seconds = header && /^\d+$/.test(header) ? Number(header) : null;
        const date = header && seconds === null ? Date.parse(header) : NaN;
        const retryAfterMs = seconds !== null ? Math.min(60_000, seconds * 1000)
          : Number.isFinite(date) ? Math.max(0, Math.min(60_000, date - Date.now())) : undefined;
        throw Object.assign(new ApiError(body?.error?.message ?? 'Background location update failed.',
          body?.error?.code ?? 'REQUEST_FAILED', response.status), { retryAfterMs });
      }
      try { return envelope(body); }
      catch { throw new ApiError('Background location response was invalid.', 'INVALID_RESPONSE'); }
    } catch (error) { if (error instanceof ApiError) throw error; throw new ApiError('Background location connection interrupted.', 'CONNECTION_INTERRUPTED'); }
    finally { clearTimeout(timer); }
  }
  return {
    async position(token: string, sequence: number, position: Position) { return readTrackingResult(await send('position', token, { sequence, ...position }), {}); },
    async stop(token: string) { const result = await send('stop', token, {}); if (result.stopped !== true) throw new ApiError('Location stop was not confirmed.', 'INVALID_RESPONSE'); },
  };
}
