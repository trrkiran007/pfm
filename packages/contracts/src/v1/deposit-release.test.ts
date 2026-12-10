import { describe, expect, it } from 'vitest';
import { generateOpenApiDocument } from '../openapi-registry';
import * as B from './bookings';
import { I3_OPERATIONS, V1_ROUTES } from './routes';

/**
 * I6 slice 8 contract (BKG-12, BR-BKG-09, OQ-220, OQ-225, R13, R32 / OQ-294, ADR-0007, ADR-0014). Staff decide a booking's
 * deposit once it ended: `POST /properties/{propertyId}/bookings/{bookingId}/deposit-release` with the version read, the amount
 * released (integer paise, 0 forfeits) and a reason for any deduction (1 to 300 characters after trimming). Idempotency-Key
 * required. The booking answer carries, additively, `depositRelease { state, held, released, deducted, decidedBy, decidedAt }`
 * (the booking's `deposit` already names its amount) and the reason on staff reads only (never on `/me`). The statement
 * documents the `deposit_released` ledger type (R32). Synthetic only.
 */
const doc = generateOpenApiDocument('0.0.0-test');
const route = (id: string) => I3_OPERATIONS.find((r) => r.operationId === id)!;
type Schema = { properties?: Record<string, unknown>; required?: string[]; enum?: string[] };
const schemas = (doc.components?.schemas ?? {}) as Record<string, Schema>;

describe('BKG-12 the deposit release body', () => {
  it('BKG-12: a release in full, a part with a reason and a forfeiture (0 with a reason) parse', () => {
    expect(B.DepositReleaseBody.parse({ version: 3, released: '500000' })).toEqual({ version: 3, released: '500000' });
    expect(B.DepositReleaseBody.parse({ version: 3, released: '350000', reason: '  Broken chair  ' })).toEqual({
      version: 3,
      released: '350000',
      reason: 'Broken chair',
    });
    expect(B.DepositReleaseBody.parse({ version: 3, released: '0', reason: 'Hall damaged' }).released).toBe('0');
    expect(B.DepositReleaseBody.parse({ version: 3, released: '500000', reason: null }).reason).toBeNull();
  });

  it('BKG-12 / BR-MNY-01: a negative, fractional or non-string amount, a 301-character reason, a missing version or an unknown field is refused', () => {
    for (const body of [
      { version: 3, released: '-1' },
      { version: 3, released: '1.5' },
      { version: 3, released: 500000 },
      { version: 3 },
      { released: '500000' },
      { version: 3, released: '0', reason: 'r'.repeat(301) },
      { version: 3, released: '500000', refund: '1' },
    ])
      expect(B.DepositReleaseBody.safeParse(body).success, JSON.stringify(body)).toBe(false);
  });

  it('BKG-12 / OQ-219 (ct m1): the reason counts trimmed code points like the domain and migration 0108: 1 to 300 when present', () => {
    const astral = '\u{1F600}';
    const ok = (reason: string) => B.DepositReleaseBody.safeParse({ version: 3, released: '0', reason });
    expect(ok(astral.repeat(300)).success).toBe(true);
    expect(ok(`  ${'r'.repeat(300)}  `).success).toBe(true);
    expect(ok('r').success).toBe(true);
    expect(ok(astral.repeat(301)).success).toBe(false);
    expect(ok('r'.repeat(301)).success).toBe(false);
    for (const blank of ['', '   ', '\u00a0\u2003']) expect(ok(blank).success, JSON.stringify(blank)).toBe(false);
  });

  it('BKG-12: the OpenAPI ReleaseBookingDeposit requires version and released; reason is optional', () => {
    const s = schemas.ReleaseBookingDeposit ?? {};
    expect(Object.keys(s.properties ?? {}).sort()).toEqual(['reason', 'released', 'version']);
    expect((s.required ?? []).sort()).toEqual(['released', 'version']);
  });
});

describe('BKG-12 the booking shows its deposit', () => {
  it('BKG-12: depositRelease { state, held, released, deducted, decidedBy, decidedAt } parses with and without the staff reason; absent still parses', () => {
    const example = route('getBooking').examples!.response as Record<string, unknown>;
    const decided = {
      state: 'partially_released',
      held: '500000',
      released: '350000',
      deducted: '150000',
      decidedBy: 'staff',
      decidedAt: '2026-12-07T08:00:00Z',
    };
    expect(
      B.BookingSchema.parse({ ...example, depositRelease: { ...decided, reason: 'Broken chair' } }).depositRelease,
    ).toEqual({
      ...decided,
      reason: 'Broken chair',
    });
    expect('reason' in B.BookingSchema.parse({ ...example, depositRelease: decided }).depositRelease!).toBe(false);
    const held = {
      state: 'held',
      held: '500000',
      released: null,
      deducted: null,
      decidedBy: null,
      decidedAt: null,
    };
    expect(B.BookingSchema.parse({ ...example, depositRelease: held }).depositRelease).toEqual(held);
    expect('depositRelease' in B.BookingSchema.parse(example)).toBe(false);
    expect(B.BookingSchema.parse({ ...example, depositRelease: null }).depositRelease).toBeNull();
  });

  it('BKG-12: the deposit states are held, released, partially_released, forfeited, refunded and not_taken; decidedBy staff or system', () => {
    const d = schemas.BookingDeposit ?? {};
    const props = (d.properties ?? {}) as Record<string, Schema>;
    expect(Object.keys(props).sort()).toEqual(
      ['decidedAt', 'decidedBy', 'deducted', 'held', 'reason', 'released', 'state'].sort(),
    );
    expect(props.state!.enum).toEqual(['held', 'released', 'partially_released', 'forfeited', 'refunded', 'not_taken']);
    expect(d.required ?? []).not.toContain('reason');
    const booking = schemas.Booking ?? {};
    expect(Object.keys(booking.properties ?? {})).toContain('depositRelease');
    expect(booking.required ?? []).not.toContain('depositRelease');
  });
});

describe('BKG-12 the deposit release route', () => {
  const r = () => route('releaseBookingDeposit');

  it('BKG-12 / ADR-0007: POST .../bookings/{bookingId}/deposit-release, idempotent, answers the booking (200), staff only', () => {
    expect(r()).toBeDefined();
    expect(r().method).toBe('post');
    expect(r().path).toBe('/properties/{propertyId}/bookings/{bookingId}/deposit-release');
    expect(r().idempotent).toBe(true);
    expect(r().status).toBe(200);
    expect(r().body).toBe(B.DepositReleaseBody);
    expect(r().response).toBe(B.BookingSchema);
    expect(r().requirements).toEqual(expect.arrayContaining(['BKG-12', 'OQ-220', 'OQ-225']));
    expect(r().description).toContain('bkg.deposit_release');
  });

  it('BKG-12: the route documents its codes (flag off 404 FEATURE_DISABLED, over-release 422, not ended or decided 409)', () => {
    expect(r().codes).toEqual({
      400: ['VALIDATION_FAILED'],
      403: ['FORBIDDEN', 'MODULE_DISABLED'],
      404: ['NOT_FOUND', 'FEATURE_DISABLED'],
      409: ['VERSION_CONFLICT', 'INVALID_STATE'],
      422: ['DEPOSIT_RELEASE_EXCEEDS_HELD', 'IDEMPOTENCY_KEY_REUSED'],
    });
    const op = (doc.paths?.['/api/v1/properties/{propertyId}/bookings/{bookingId}/deposit-release'] as never as {
      post: { responses: Record<string, unknown>; operationId: string };
    })!.post;
    expect(op.operationId).toBe('releaseBookingDeposit');
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '400', '403', '404', '409', '422']));
  });

  it('BKG-12: its synthetic examples parse (request and response, the response a staff answer with the reason)', () => {
    const ex = r().examples!;
    expect(B.DepositReleaseBody.safeParse(ex.request).success).toBe(true);
    const res = B.BookingSchema.parse(ex.response);
    expect(res.depositRelease).toMatchObject({ state: 'partially_released', reason: expect.any(String) });
  });

  // OQ-354 (owner ruling R12, 2026-12-10, A15 approved): the former "last route" pin becomes presence plus the relative order of
  // every route up to and including the deposit release; later iterations append their routes after it.
  it('OQ-113 / OQ-354: it is present, and the routes up to and including it keep their relative order', () => {
    const ops = V1_ROUTES.map((r) => r.operationId);
    expect(ops).toContain('releaseBookingDeposit');
    expect(ops.filter((o) => ROUTES_TO_DEPOSIT_RELEASE.includes(o))).toEqual(ROUTES_TO_DEPOSIT_RELEASE);
  });
});

describe('R32 / OQ-294 the statement documents deposit_released', () => {
  it('OQ-294: StatementLine.entryType includes deposit_released, after booking_refund', () => {
    const e = ((schemas.StatementLine?.properties ?? {}) as Record<string, Schema>).entryType!.enum!;
    expect(e.slice(-2)).toEqual(['booking_refund', 'deposit_released']);
  });
});

/** OQ-354: the operation ids of the route table up to and including releaseBookingDeposit (v0.1.0-i6.1), in order. */
const ROUTES_TO_DEPOSIT_RELEASE: readonly string[] = [
  'requestOtp',
  'loginWithOtp',
  'loginWithPassword',
  'refreshSession',
  'requestPasswordReset',
  'confirmPasswordReset',
  'requestInvitationOtp',
  'acceptInvitation',
  'logout',
  'logoutAll',
  'switchContext',
  'enrollMfa',
  'activateMfa',
  'getMe',
  'getMyContexts',
  'listMySessions',
  'revokeMySession',
  'listMyDevices',
  'revokeMyDevice',
  'changeMyPassword',
  'listTenants',
  'provisionTenant',
  'getPlatformTenant',
  'listPlans',
  'listTemplates',
  'getPlatformFlags',
  'setFeatureFlag',
  'getTenant',
  'updateTenant',
  'requestLogoUpload',
  'getTenantUsage',
  'listTenantUsers',
  'deactivateUser',
  'listInvitations',
  'createInvitation',
  'revokeInvitation',
  'listProperties',
  'createProperty',
  'getProperty',
  'updateProperty',
  'getPropertySettings',
  'updatePropertySettings',
  'getPropertyModules',
  'updatePropertyModules',
  'getPropertyTerminology',
  'updatePropertyTerminology',
  'archiveProperty',
  'searchAuditLog',
  'exportAuditLog',
  'getStructureLevels',
  'setStructureLevels',
  'listStructureNodes',
  'createStructureNode',
  'updateStructureNode',
  'generateStructure',
  'listUnitTypes',
  'createUnitType',
  'updateUnitType',
  'listUnits',
  'createUnit',
  'getUnitImportTemplate',
  'importUnits',
  'getUnit',
  'updateUnit',
  'listParkingSpaces',
  'generateParkingSpaces',
  'updateParkingSpace',
  'setParkingEntitlements',
  'listParkingAllotments',
  'createParkingAllotment',
  'swapParkingAllotments',
  'releaseParkingAllotment',
  'importParkingAllotments',
  'previewParkingDraw',
  'getParkingDraw',
  'confirmParkingDraw',
  'listMembers',
  'createMember',
  'getMember',
  'updateMember',
  'changeMemberStatus',
  'importMembers',
  'listUnitOccupancies',
  'createUnitOccupancy',
  'endOccupancy',
  'changePrimaryContact',
  'listMyUnits',
  'getMyProfile',
  'updateMyProfile',
  'getJoinCode',
  'issueJoinCode',
  'disableJoinCode',
  'createJoinRequest',
  'listJoinRequests',
  'approveJoinRequest',
  'rejectJoinRequest',
  'createFamilyInvitation',
  'listFamilyInvitations',
  'approveFamilyInvitation',
  'rejectFamilyInvitation',
  'getResidencySettings',
  'updateResidencySettings',
  'listAmenities',
  'createAmenity',
  'getAmenity',
  'updateAmenity',
  'setAmenitySchedule',
  'listAmenityBlackouts',
  'createAmenityBlackout',
  'deleteAmenityBlackout',
  'setAmenityPriceRules',
  'setAmenityCancellationPolicy',
  'requestAmenityPhotoUpload',
  'confirmAmenityPhoto',
  'orderAmenityPhotos',
  'getAmenityPhotoLink',
  'getAmenityAvailability',
  'quoteBooking',
  'createBooking',
  'listBookings',
  'listBlackoutAffectedBookings',
  'getBooking',
  'approveBooking',
  'rejectBooking',
  'cancelBooking',
  'checkInBooking',
  'completeBooking',
  'markBookingNoShow',
  'closeAmenity',
  'listMyBookings',
  'getMyBooking',
  'getBookingSettings',
  'updateBookingSettings',
  'listCollectingEntities',
  'createCollectingEntity',
  'getCollectingEntity',
  'updateCollectingEntity',
  'cancelCollectingEntityChange',
  'getBillingSettings',
  'updateBillingSettings',
  'getPaymentSettings',
  'updatePaymentSettings',
  'putGatewayCredential',
  'getGatewayCredential',
  'getParkingBilling',
  'updateParkingBilling',
  'listNumberSeries',
  'openNumberSeries',
  'updateNumberSeries',
  'listInvoices',
  'createInvoice',
  'getInvoice',
  'cancelInvoice',
  'reverseCreditApplication',
  'reverseOpeningLot',
  'importOpeningBalances',
  'getOpeningImport',
  'listAccounts',
  'getAccount',
  'getInvoicePdfLink',
  'getStatement',
  'requestStatementExport',
  'getStatementExport',
  'listMyAccounts',
  'getMyAccount',
  'listMyInvoices',
  'getMyInvoice',
  'getMyInvoicePdfLink',
  'getMyStatement',
  'requestMyStatementExport',
  'getMyStatementExport',
  'listChargeHeads',
  'createChargeHead',
  'getChargeHead',
  'updateChargeHead',
  'listFeePlans',
  'createFeePlan',
  'getFeePlan',
  'updateFeePlan',
  'listFeePlanAssignments',
  'createFeePlanAssignment',
  'deleteFeePlanAssignment',
  'previewInvoiceRun',
  'listInvoiceRuns',
  'getInvoiceRun',
  'listInvoiceRunItems',
  'postInvoiceRun',
  'resumeInvoiceRun',
  'discardInvoiceRun',
  'recordOfflinePayment',
  'confirmPayment',
  'rejectPayment',
  'changeChequeStatus',
  'requestPaymentInstrumentUpload',
  'listPayments',
  'previewOfflineAllocation',
  'getPayment',
  'listReceipts',
  'getDailyCollections',
  'getReceipt',
  'listMyPayments',
  'listMyReceipts',
  'createOnlinePaymentOrder',
  'verifyOnlinePayment',
  'payMyInvoice',
  'verifyMyOnlinePayment',
  'receiveRazorpayWebhook',
  'requestPaymentReversal',
  'approvePaymentReversal',
  'rejectPaymentReversal',
  'getDocumentTemplate',
  'putDocumentTemplate',
  'requestDocumentTemplateImageUpload',
  'getReceiptPdfLink',
  'getPaymentInstrumentLink',
  'getMyReceiptPdfLink',
  'verifyReceipt',
  'getConvenienceFees',
  'updateConvenienceFees',
  'getMyInvoicePayQuote',
  'getDailyConvenienceFees',
  'getSettlementLag',
  'updateSettlementLag',
  'requestSettlementUpload',
  'importSettlementReport',
  'listSettlementImports',
  'getSettlementImport',
  'listSettlementLines',
  'requestReceiptReprint',
  'resendReceipt',
  'listReceiptReprints',
  'getReceiptReprintPdfLink',
  'getMyPayment',
  'openBookingPaymentOrder',
  'payBookingFromCredit',
  'switchBookingPaymentOption',
  'getBookingCancellationPreview',
  'releaseBookingDeposit',
];
