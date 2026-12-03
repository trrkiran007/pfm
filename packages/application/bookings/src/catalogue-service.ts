import {
  abort,
  abortable,
  AppErrorCodes,
  auditBy,
  must,
  type Page,
  type RequestMeta,
} from '@propsquare/application-kernel';
import {
  DEFAULT_BOOKING_SETTINGS,
  DEFAULT_CANCELLATION_TIERS,
  createAmenity,
  defaultPriceTable,
  defaulterBlockChange,
  newBlackout,
  requireChargeHeadForPaidRule,
  updateAmenity,
  validateBookingSettings,
  validateCancellationTiers,
  validatePriceTable,
  validateWeeklyWindows,
  type Amenity,
  type AmenityPatch,
  type AmenityStatus,
  type Blackout,
  type BookingSettings,
  type CancellationTier,
  type CreateAmenityInput,
  type PriceTable,
  type WeeklyWindow,
} from '@propsquare/domain-bookings';
import {
  domainError,
  err,
  ok,
  isUuid,
  type Actor,
  type DomainError,
  type Permission,
  type Result,
} from '@propsquare/shared-kernel';
import {
  auditDenialAfter,
  enter,
  invalidState,
  notFound,
  notFoundAudited,
  versionConflict,
  type Deny,
  type Entered,
} from './access';
import type { BookingsDeps, BookingsTx, R } from './ports';
import { billingEnabled } from './quote-charge';

export interface AmenityDetail {
  readonly amenity: Amenity;
  readonly schedule: readonly WeeklyWindow[];
  readonly pricing: PriceTable;
  readonly cancellationPolicy: readonly CancellationTier[];
  /**
   * I6 slice 2 (OQ-228): whether the paid rule's charge head is a live head of this property now (read through Receivables'
   * published query outside the bookings transaction); false for a paid rule without a head, null for a free rule. A paid
   * amenity whose head is unusable cannot be quoted (422 BOOKING_CHARGE_NOT_POSTABLE, charge_head_unusable).
   */
  readonly chargeHeadUsable: boolean | null;
}

export interface AmenityListQuery {
  readonly status?: AmenityStatus | undefined;
  readonly structureNodeId?: string | undefined;
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface PriceRulesInput {
  readonly basis: PriceTable['basis'];
  readonly standardMinor: bigint;
  readonly depositMinor: bigint;
  readonly weekendMinor: bigint | null;
  readonly peak: {
    readonly weekdays: readonly WeeklyWindow['weekday'][];
    readonly fromMinute: number;
    readonly toMinute: number;
    readonly amountMinor: bigint;
  } | null;
  /**
   * AMN-04 / OQ-208: the receivables charge head of the fee. Absent keeps the stored head (F2); null clears it. A free
   * rule never keeps one.
   */
  readonly chargeHeadId?: string | null;
}

const CONSUMER_STATUSES: readonly AmenityStatus[] = ['active', 'under_maintenance'];

const invalidField = (field: string, message: string): DomainError =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);

/** AMN-01 photo formats and limits (API-07 signed uploads enforce them again at the store). */
export const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PHOTO_UPLOAD_TTL_SECONDS = 600;
const PHOTO_DOWNLOAD_TTL_SECONDS = 300;

const isPhotoType = (value: string): value is (typeof PHOTO_TYPES)[number] =>
  (PHOTO_TYPES as readonly string[]).includes(value);
const invalidContentType = (): DomainError => invalidField('contentType', `must be one of ${PHOTO_TYPES.join(', ')}`);

/** Object key of an amenity photo: UUID path segments only, never a file name or a number (ADR-0008). */
const photoKey = (tenantId: string, propertyId: string, amenityId: string, photoId: string): string =>
  `bookings/${tenantId}/${propertyId}/amenities/${amenityId}/${photoId}`;

/** Amenity catalogue, schedules, blackouts, price rules, cancellation policy and booking settings (AMN-01..08, BKG-10). */
export class CatalogueService {
  constructor(private readonly d: BookingsDeps) {}

  // ---------------- Amenities (AMN-01, AMN-02, AMN-05..07, AMN-13) ----------------

  async createAmenity(actor: Actor, propertyId: string, input: CreateAmenityInput, meta: RequestMeta): R<Amenity> {
    const e = await enter(this.d, actor, propertyId, 'amenity:create', meta, { type: 'amenity' }, 'amenities');
    if (!e.ok) return e;
    if (input.structureNodeId) {
      const node = await this.structureNode(e.value, propertyId, input.structureNodeId);
      if (!node.ok) return node;
    }
    const created = createAmenity(input, { id: this.d.ids.next(), tenantId: e.value.tenantId, propertyId });
    if (!created.ok) return created;
    const amenity = created.value;
    // Fix F12 (OQ-289, R31): the defaulter block cannot be turned on while billing is off (read before the write transaction).
    if (amenity.eligibility.blockDefaulters) {
      const change = defaulterBlockChange(null, true, await billingEnabled(this.d, e.value.tenantId, propertyId));
      if (!change.ok) return change;
    }
    return this.write(e.value, propertyId, actor, meta, 'amenity:create', async (tx) => {
      await tx.amenities.insert(amenity);
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity.created',
        entityType: 'amenity',
        entityId: amenity.id,
        tenantId: e.value.tenantId,
        propertyId,
        after: amenityAudit(amenity),
      });
      return ok(amenity);
    });
  }

  async updateAmenity(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    patch: AmenityPatch,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Amenity> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    if (patch.structureNodeId) {
      const node = await this.structureNode(e.value, propertyId, patch.structureNodeId);
      if (!node.ok) return node;
    }
    // Fix F12 (OQ-289, R31): billing is read before the write transaction when the patch would turn the block on.
    const billingOn =
      patch.eligibility?.blockDefaulters === true ? await billingEnabled(this.d, e.value.tenantId, propertyId) : true;
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx) => {
      const before = await tx.amenities.get(amenityId, { forUpdate: true });
      if (!before) return err(notFound());
      if (before.version !== expectedVersion) return err(versionConflict());
      const future =
        patch.mode !== undefined && patch.mode !== before.mode
          ? await tx.bookings.countFutureBlocking(amenityId, this.d.clock.now())
          : 0;
      const after = updateAmenity(before, patch, future);
      if (!after.ok) return after;
      const change = defaulterBlockChange(
        before.eligibility.blockDefaulters,
        after.value.eligibility.blockDefaulters,
        billingOn,
      );
      if (!change.ok) return change;
      if (!(await tx.amenities.update(after.value, expectedVersion))) return err(versionConflict());
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity.updated',
        entityType: 'amenity',
        entityId: amenityId,
        tenantId: e.value.tenantId,
        propertyId,
        before: amenityAudit(before),
        after: amenityAudit(after.value),
      });
      return ok(after.value);
    });
  }

  // ---------------- Amenity photos (AMN-01, API-07) ----------------

  /**
   * AMN-01: signed upload for one photo. The object key is built from UUIDs (tenant, property, amenity, photo) and
   * the photo is attached only by `confirmPhoto` after the stored object has been checked.
   */
  async requestPhotoUpload(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    contentType: string,
    meta: RequestMeta,
  ): R<{
    photoId: string;
    key: string;
    url: string;
    fields: Record<string, string>;
    expiresAt: string;
    maxBytes: number;
  }> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    if (!isPhotoType(contentType)) return err(invalidContentType());
    const exists = await this.read(e.value, propertyId, actor, (tx) => tx.amenities.get(amenityId));
    if (!exists) return err(notFound());
    const photoId = this.d.ids.next();
    const key = photoKey(e.value.tenantId, propertyId, amenityId, photoId);
    const signed = await this.d.photos.presignUpload({
      key,
      contentType,
      maxBytes: PHOTO_MAX_BYTES,
      expiresInSeconds: PHOTO_UPLOAD_TTL_SECONDS,
    });
    return ok({ photoId, key, ...signed, maxBytes: PHOTO_MAX_BYTES });
  }

  /**
   * AMN-01: attaches an uploaded photo. The stored object must exist under the key, carry the declared type and be
   * within the size limit (400 otherwise, 404 when there is no object). Attaching an attached photo is a no-op.
   */
  async confirmPhoto(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    photoId: string,
    input: { readonly contentType: string; readonly expectedVersion: number },
    meta: RequestMeta,
  ): R<Amenity> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    if (!isPhotoType(input.contentType)) return err(invalidContentType());
    const before = await this.read(e.value, propertyId, actor, (tx) => tx.amenities.get(amenityId));
    if (!before) return err(notFound());
    if (before.photos.includes(photoId)) return ok(before);
    const stored = await this.d.photos.inspectObject(photoKey(e.value.tenantId, propertyId, amenityId, photoId));
    if (!stored) return err(notFound());
    if (stored.contentType !== input.contentType || stored.sizeBytes < 1 || stored.sizeBytes > PHOTO_MAX_BYTES) {
      return err(invalidField('file', `the uploaded file must be ${input.contentType} and at most 5 MB`));
    }
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx) => {
      const current = await tx.amenities.get(amenityId, { forUpdate: true });
      if (!current) return err(notFound());
      if (current.photos.includes(photoId)) return ok(current);
      if (current.version !== input.expectedVersion) return err(versionConflict());
      const after = updateAmenity(current, { photos: [...current.photos, photoId] }, 0);
      if (!after.ok) return after;
      if (!(await tx.amenities.update(after.value, input.expectedVersion))) return err(versionConflict());
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity.photos_changed',
        entityType: 'amenity',
        entityId: amenityId,
        tenantId: e.value.tenantId,
        propertyId,
        before: { photos: [...current.photos] },
        after: { photos: [...after.value.photos] },
      });
      return ok(after.value);
    });
  }

  /** AMN-01: reorder or remove photos. The list must name attached photos only, each once, in display order. */
  async orderPhotos(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    photos: readonly string[],
    expectedVersion: number,
    meta: RequestMeta,
  ): R<Amenity> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx) => {
      const current = await tx.amenities.get(amenityId, { forUpdate: true });
      if (!current) return err(notFound());
      if (current.version !== expectedVersion) return err(versionConflict());
      const attached = new Set(current.photos);
      if (new Set(photos).size !== photos.length || photos.some((p) => !attached.has(p))) {
        return err(invalidField('photos', 'must list attached photos only, each once'));
      }
      const after = updateAmenity(current, { photos: [...photos] }, 0);
      if (!after.ok) return after;
      if (!(await tx.amenities.update(after.value, expectedVersion))) return err(versionConflict());
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity.photos_changed',
        entityType: 'amenity',
        entityId: amenityId,
        tenantId: e.value.tenantId,
        propertyId,
        before: { photos: [...current.photos] },
        after: { photos: [...after.value.photos] },
      });
      return ok(after.value);
    });
  }

  /** API-07: a short-lived signed download link for an attached photo. Consumers see photos of bookable amenities only. */
  async photoLink(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    photoId: string,
    meta: RequestMeta,
  ): R<{ url: string; expiresAt: string }> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:read',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const amenity = await this.read(e.value, propertyId, actor, (tx) => tx.amenities.get(amenityId));
    if (!amenity || !amenity.photos.includes(photoId)) return err(notFound());
    if (!e.value.staff && !CONSUMER_STATUSES.includes(amenity.status)) return err(notFound());
    const url = await this.d.photos.presignDownload(
      photoKey(e.value.tenantId, propertyId, amenityId, photoId),
      PHOTO_DOWNLOAD_TTL_SECONDS,
    );
    const expiresAt = new Date(this.d.clock.now().getTime() + PHOTO_DOWNLOAD_TTL_SECONDS * 1000).toISOString();
    return ok({ url, expiresAt });
  }

  /** Staff see every amenity; consumers see active and under-maintenance amenities (hidden ones are not found). */
  async listAmenities(actor: Actor, propertyId: string, q: AmenityListQuery, meta: RequestMeta): R<Page<Amenity>> {
    const e = await enter(this.d, actor, propertyId, 'amenity:read', meta, { type: 'amenity' }, 'amenities');
    if (!e.ok) return e;
    const statuses = e.value.staff ? undefined : CONSUMER_STATUSES;
    if (q.status && statuses && !statuses.includes(q.status)) return ok({ items: [], nextCursor: null });
    const filter = q.status ? { statuses: [q.status] } : statuses ? { statuses } : {};
    if (!q.structureNodeId) {
      return ok(
        await this.read(e.value, propertyId, actor, (tx) =>
          tx.amenities.list(filter, { limit: q.limit, ...(q.cursor ? { cursor: q.cursor } : {}) }),
        ),
      );
    }
    const flag = await this.d.flags.isEnabled(e.value.tenantId, 'amn.structure_link');
    if (!flag) return err(domainError(AppErrorCodes.FEATURE_DISABLED, 'Structure links are not enabled'));
    // m16: the matching ids are found first (ancestry is another context's query, so it runs outside the transaction),
    // then the page is read with the keyset cursor, so every match is reachable and nextCursor is set when more follow.
    const items = await this.read(e.value, propertyId, actor, async (tx) =>
      (await tx.amenities.all()).filter((a) => !statuses || statuses.includes(a.status)),
    );
    const nodeIds = items.map((a) => a.structureNodeId).filter((x): x is string => x !== null);
    const ancestry = nodeIds.length
      ? await this.d.structure.ancestry(e.value.tenantId, propertyId, [...new Set(nodeIds)])
      : {};
    const ids = items
      .filter((a) => a.structureNodeId !== null && (ancestry[a.structureNodeId] ?? []).includes(q.structureNodeId!))
      .map((a) => a.id);
    return ok(
      await this.read(e.value, propertyId, actor, (tx) =>
        tx.amenities.list(
          { ...(statuses ? { statuses } : {}), ids },
          { limit: q.limit, ...(q.cursor ? { cursor: q.cursor } : {}) },
        ),
      ),
    );
  }

  async getAmenity(actor: Actor, propertyId: string, amenityId: string, meta: RequestMeta): R<AmenityDetail> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:read',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const found = await this.read(e.value, propertyId, actor, async (tx) => {
      const amenity = await tx.amenities.get(amenityId);
      if (!amenity) return null;
      return {
        amenity,
        schedule: await tx.schedules.list(amenityId),
        pricing: (await tx.prices.get(amenityId)) ?? defaultPriceTable(),
        cancellationPolicy: (await tx.policies.get(amenityId)) ?? [...DEFAULT_CANCELLATION_TIERS],
      };
    });
    if (!found)
      return notFoundAudited(
        this.d,
        actor,
        'amenity:read',
        e.value,
        propertyId,
        { type: 'amenity', id: amenityId },
        meta,
      );
    if (!e.value.staff && found.amenity.status === 'hidden') return err(notFound());
    const head = found.pricing.chargeHeadId ?? null;
    const chargeHeadUsable =
      found.pricing.basis === 'free'
        ? null
        : head === null
          ? false
          : (await this.d.charges.usableChargeHeads(e.value.tenantId, propertyId, [head])).has(head);
    return ok({ ...found, chargeHeadUsable });
  }

  // ---------------- Weekly hours (AMN-03) ----------------

  /** AMN-03 / m10: replaces the weekly hours. Guarded by the amenity version, which the write bumps. */
  async setSchedule(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    windows: readonly WeeklyWindow[],
    expectedVersion: number,
    meta: RequestMeta,
  ): R<{ windows: WeeklyWindow[]; amenityVersion: number }> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const valid = validateWeeklyWindows(windows);
    if (!valid.ok) return valid;
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx, deny) => {
      const bumped = await this.lockAndBump(tx, amenityId, expectedVersion, deny);
      if (!bumped.ok) return bumped;
      const before = await tx.schedules.list(amenityId);
      await tx.schedules.replace(amenityId, valid.value);
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity-schedule.set',
        entityType: 'amenity_schedule',
        entityId: amenityId,
        tenantId: e.value.tenantId,
        propertyId,
        before: { windows: before },
        after: { windows: valid.value, amenityVersion: bumped.value.version },
      });
      return ok({ windows: valid.value, amenityVersion: bumped.value.version });
    });
  }

  // ---------------- Blackouts (AMN-03; closures are slice 4) ----------------

  async listBlackouts(actor: Actor, propertyId: string, amenityId: string, meta: RequestMeta): R<Blackout[]> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:read',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const result = await this.read(e.value, propertyId, actor, async (tx) => {
      if (!(await tx.amenities.get(amenityId))) return null;
      return tx.blackouts.list(amenityId);
    });
    if (!result)
      return notFoundAudited(
        this.d,
        actor,
        'amenity:read',
        e.value,
        propertyId,
        { type: 'amenity', id: amenityId },
        meta,
      );
    return ok(result);
  }

  async addBlackout(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    input: { startsAt: Date; endsAt: Date; reason: string },
    meta: RequestMeta,
  ): R<Blackout> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const created = newBlackout({
      id: this.d.ids.next(),
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      reason: input.reason,
      closure: false,
    });
    if (!created.ok) return created;
    const blackout = created.value;
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx, deny) => {
      // m9: the same amenity lock as booking creation, so a concurrent create cannot land inside the new blackout.
      if (!(await tx.amenities.get(amenityId, { forUpdate: true }))) return deny({ type: 'amenity', id: amenityId });
      await tx.blackouts.insert(amenityId, blackout);
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity-blackout.created',
        entityType: 'amenity_blackout',
        entityId: blackout.id,
        tenantId: e.value.tenantId,
        propertyId,
        after: blackoutAudit(blackout),
      });
      return ok(blackout);
    });
  }

  async deleteBlackout(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    blackoutId: string,
    meta: RequestMeta,
  ): R<true> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx, deny) => {
      const b = await tx.blackouts.get(blackoutId);
      if (!b || b.amenityId !== amenityId) return deny({ type: 'amenity_blackout', id: blackoutId });
      if (b.closure)
        return err(invalidState('A maintenance closure is cancelled through the closure action, not deleted'));
      if (b.startsAt.getTime() <= this.d.clock.now().getTime())
        return err(invalidState('Only future blackout periods can be removed'));
      await tx.blackouts.delete(blackoutId);
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity-blackout.deleted',
        entityType: 'amenity_blackout',
        entityId: blackoutId,
        tenantId: e.value.tenantId,
        propertyId,
        before: blackoutAudit(b),
      });
      return ok(true as const);
    });
  }

  // ---------------- Prices and cancellation (AMN-04, AMN-08) ----------------

  /** AMN-04 / m10: replaces the price rules. Guarded by the amenity version, which the write bumps. */
  async setPriceRules(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    input: PriceRulesInput,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<{ table: PriceTable; amenityVersion: number }> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const named = input.chargeHeadId;
    const table: PriceTable = {
      basis: input.basis,
      standardMinor: input.standardMinor,
      depositMinor: input.depositMinor,
      weekendMinor: input.weekendMinor,
      peak: input.peak ? { ...input.peak, weekdays: [...input.peak.weekdays] } : null,
      currency: 'INR',
      chargeHeadId: named ?? null,
    };
    const valid = validatePriceTable(table);
    if (!valid.ok) return valid;
    // OQ-208 / F3: a named head is checked through Receivables' published query before the bookings transaction opens
    // (no cross-context call inside it); the answer is applied after the amenity is found and locked, so 404 and 409
    // still come first. A missing, deleted, other-property or other-tenant head is the same 400 (the I4 rule).
    const headUsable =
      named === undefined || named === null
        ? true
        : (await this.d.charges.usableChargeHeads(e.value.tenantId, propertyId, [named])).has(named);
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx, deny) => {
      const bumped = await this.lockAndBump(tx, amenityId, expectedVersion, deny);
      if (!bumped.ok) return bumped;
      // The abort rolls the version bump back.
      if (!headUsable) abort(invalidField('chargeHeadId', 'must name a charge head of this property'));
      const before = (await tx.prices.get(amenityId)) ?? defaultPriceTable();
      // F2: an absent head keeps the stored one on a paid rule; a free rule carries none.
      const chargeHeadId =
        named !== undefined ? named : valid.value.basis === 'free' ? null : (before.chargeHeadId ?? null);
      // F1 (AMN-04 / OQ-208): a paid rule without a head is 422 CHARGE_HEAD_REQUIRED.
      const saved = must(requireChargeHeadForPaidRule({ ...valid.value, chargeHeadId }));
      await tx.prices.replace(amenityId, saved);
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.amenity-price-rules.set',
        entityType: 'amenity_price_rule',
        entityId: amenityId,
        tenantId: e.value.tenantId,
        propertyId,
        before: priceAudit(before),
        after: { ...priceAudit(saved), amenityVersion: bumped.value.version },
      });
      return ok({ table: saved, amenityVersion: bumped.value.version });
    });
  }

  /** AMN-08 / m10: replaces the refund tiers. Guarded by the amenity version, which the write bumps. */
  async setCancellationPolicy(
    actor: Actor,
    propertyId: string,
    amenityId: string,
    tiers: readonly CancellationTier[],
    expectedVersion: number,
    meta: RequestMeta,
  ): R<{ tiers: CancellationTier[]; amenityVersion: number }> {
    const e = await enter(
      this.d,
      actor,
      propertyId,
      'amenity:update',
      meta,
      { type: 'amenity', id: amenityId },
      'amenities',
    );
    if (!e.ok) return e;
    const valid = validateCancellationTiers(tiers);
    if (!valid.ok) return valid;
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx, deny) => {
      const bumped = await this.lockAndBump(tx, amenityId, expectedVersion, deny);
      if (!bumped.ok) return bumped;
      const before = (await tx.policies.get(amenityId)) ?? [...DEFAULT_CANCELLATION_TIERS];
      await tx.policies.replace(amenityId, valid.value);
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.cancellation-policy.set',
        entityType: 'cancellation_policy',
        entityId: amenityId,
        tenantId: e.value.tenantId,
        propertyId,
        before: { tiers: before },
        after: { tiers: valid.value, amenityVersion: bumped.value.version },
      });
      return ok({ tiers: valid.value, amenityVersion: bumped.value.version });
    });
  }

  // ---------------- Booking settings (BKG-04, BKG-10, BKG-11) ----------------

  async getBookingSettings(
    actor: Actor,
    propertyId: string,
    meta: RequestMeta,
  ): R<BookingSettings & { version: number }> {
    const e = await enter(this.d, actor, propertyId, 'booking:read', meta, { type: 'property_setting' }, 'booking');
    if (!e.ok) return e;
    const stored = await this.read(e.value, propertyId, actor, (tx) => tx.settings.get());
    return ok(stored ?? { ...DEFAULT_BOOKING_SETTINGS, version: 0 });
  }

  async updateBookingSettings(
    actor: Actor,
    propertyId: string,
    patch: Partial<BookingSettings>,
    expectedVersion: number,
    meta: RequestMeta,
  ): R<BookingSettings & { version: number }> {
    const e = await enter(this.d, actor, propertyId, 'amenity:update', meta, { type: 'property_setting' }, 'booking');
    if (!e.ok) return e;
    return this.write(e.value, propertyId, actor, meta, 'amenity:update', async (tx) => {
      const current = await tx.settings.get();
      if ((current?.version ?? 0) !== expectedVersion) return err(versionConflict());
      const base: BookingSettings = current ?? DEFAULT_BOOKING_SETTINGS;
      const next = validateBookingSettings({
        reminderOffsetsHours: patch.reminderOffsetsHours ?? base.reminderOffsetsHours,
        graceMinutes: patch.graceMinutes ?? base.graceMinutes,
        holdMinutes: patch.holdMinutes ?? base.holdMinutes,
      });
      if (!next.ok) return next;
      if (!(await tx.settings.save(next.value, expectedVersion))) return err(versionConflict());
      await tx.audit.record({
        ...auditBy(actor, meta),
        action: 'bookings.booking-settings.updated',
        entityType: 'property_setting',
        entityId: null,
        tenantId: e.value.tenantId,
        propertyId,
        before: current ? { ...base } : null,
        after: { ...next.value },
      });
      return ok({ ...next.value, version: expectedVersion + 1 });
    });
  }

  // ---------------- internals ----------------

  /**
   * m10: locks the amenity row (queueing concurrent writers of its hours, prices and policy), checks the version the
   * caller read (409 VERSION_CONFLICT when stale; 404 when the amenity is not in scope) and bumps the version in the
   * same transaction. The bump is conditional on the version too, so a lost race still answers 409.
   */
  private async lockAndBump(
    tx: BookingsTx,
    amenityId: string,
    expectedVersion: number,
    deny: Deny,
  ): Promise<Result<Amenity, DomainError>> {
    const current = await tx.amenities.get(amenityId, { forUpdate: true });
    if (!current) return deny({ type: 'amenity', id: amenityId });
    if (current.version !== expectedVersion) return err(versionConflict());
    const after = updateAmenity(current, {}, 0);
    if (!after.ok) return after;
    if (!(await tx.amenities.update(after.value, expectedVersion))) return err(versionConflict());
    return ok(after.value);
  }

  /** AMN-13: the node must be a node of this property and the flag must be on. */
  private async structureNode(e: Entered, propertyId: string, nodeId: string): Promise<Result<true, DomainError>> {
    if (!isUuid(nodeId)) return err(invalidField('structureNodeId', 'must be a UUID or null'));
    if (!(await this.d.flags.isEnabled(e.tenantId, 'amn.structure_link')))
      return err(domainError(AppErrorCodes.FEATURE_DISABLED, 'Structure links are not enabled'));
    const found = await this.d.structure.ancestry(e.tenantId, propertyId, [nodeId]);
    return found[nodeId] ? ok(true as const) : err(invalidField('structureNodeId', 'is not a node of this property'));
  }

  private read<T>(e: Entered, propertyId: string, actor: Actor, fn: (tx: BookingsTx) => Promise<T>): Promise<T> {
    return this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: actor.userId }, fn);
  }

  /**
   * Writes run in one property-scoped transaction (ADR-0007: the write and its audit commit together).
   */
  private write<T>(
    e: Entered,
    propertyId: string,
    actor: Actor,
    meta: RequestMeta,
    permission: Permission,
    fn: (tx: BookingsTx, deny: Deny) => Promise<Result<T, DomainError>>,
  ): Promise<Result<T, DomainError>> {
    return auditDenialAfter(this.d, actor, permission, e, propertyId, meta, (deny) =>
      abortable(() => this.d.uow.run({ tenantId: e.tenantId, propertyId, userId: actor.userId }, (tx) => fn(tx, deny))),
    );
  }
}

export const amenityAudit = (a: Amenity) => ({
  name: a.name,
  category: a.category,
  capacity: a.capacity,
  status: a.status,
  mode: a.mode,
  approvalMode: a.approvalMode,
  slotMinutes: a.slotMinutes,
  bufferMinutes: a.bufferMinutes,
  structureNodeId: a.structureNodeId,
  version: a.version,
});

const blackoutAudit = (b: Blackout) => ({
  startsAt: b.startsAt.toISOString(),
  endsAt: b.endsAt.toISOString(),
  reason: b.reason,
  closure: b.closure,
});

const priceAudit = (t: PriceTable) => ({
  basis: t.basis,
  standardMinor: t.standardMinor.toString(),
  weekendMinor: t.weekendMinor?.toString() ?? null,
  depositMinor: t.depositMinor.toString(),
  peak: t.peak ? { ...t.peak, amountMinor: t.peak.amountMinor.toString() } : null,
  chargeHeadId: t.chargeHeadId ?? null,
});
