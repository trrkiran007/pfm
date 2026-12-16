import { abortable, appError, AppErrorCodes, must, type RequestMeta } from '@propsquare/application-kernel';
import {
  attemptOtp,
  canEnterContext,
  canIssueOtp,
  contextsFrom,
  decideRefresh,
  identifierKey,
  isLocked,
  isSessionUsable,
  markVerified,
  newChallenge,
  newSession,
  OTP_POLICY,
  parseIdentifier,
  recordFailedLogin,
  recordSuccessfulLogin,
  revokeSession,
  sessionRevoked,
  validatePassword,
  withContext,
  type ContextOption,
  type Identifier,
  type OtpPurpose,
  type Session,
  type User,
} from '@propsquare/domain-identity';
import { domainError, err, ok, type Actor, type DomainError, type Result } from '@propsquare/shared-kernel';
import { BoundedExecutor, type BackgroundTasks } from './bounded-executor';
import type { Device, IdentityDeps, IdentityTx } from './ports';

type R<T> = Promise<Result<T, DomainError>>;

export interface DeviceInput {
  readonly platform: 'web' | 'android' | 'ios' | 'desktop' | 'script';
  readonly appVersion?: string | null;
  readonly name?: string | null;
}

export interface AuthTokens {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: string;
  readonly refreshToken: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly context: { tenantId: string | null; propertyId: string | null; scope: 'tenant' | 'platform' };
}

export const invalidCredentials = () =>
  appError(AppErrorCodes.INVALID_CREDENTIALS, 'The details you entered are not correct');

/**
 * Sign-in, sessions and context (IAM-01, IAM-02, IAM-06, IAM-07, IAM-08, BR-ACC-03; ADR-0013).
 * Responses never reveal whether an account exists.
 */
export class AuthService {
  private dummyHash: Promise<string> | null = null;
  private readonly background: BackgroundTasks;

  constructor(private readonly d: IdentityDeps) {
    // R32 M2: the email OTP is sent after the commit on a bounded executor; the response never waits on the provider.
    this.background = d.background ?? new BoundedExecutor({ concurrency: 8, maxQueued: 500, onError: () => undefined });
  }

  /** A real Argon2id hash, so unknown accounts cost the same verify time as known ones (no enumeration). */
  private timingHash(): Promise<string> {
    this.dummyHash ??= this.d.passwords.hash(`timing-equaliser-${this.d.random.token(8)}`);
    return this.dummyHash;
  }

  private now() {
    return this.d.clock.now();
  }

  // ---------------- OTP ----------------

  /**
   * BR-ACC-03: issue a code (5 per hour per identifier). The response is identical whether or not an
   * account exists; codes are only delivered to identifiers that can use them.
   */
  async requestOtp(
    raw: { mobile?: string | null; email?: string | null },
    purpose: 'login' | 'password_reset',
    meta: RequestMeta,
  ): R<{ challengeId: string; expiresAt: string }> {
    const parsed = parseIdentifier(raw);
    if (!parsed.ok) return parsed;
    return this.issueChallenge(
      parsed.value,
      purpose,
      meta,
      async (tx) => !!(await tx.users.findByIdentifier(parsed.value)),
    );
  }

  /** Shared by login, reset, invitation and identifier verification. `deliver` decides whether to send. */
  async issueChallenge(
    identifier: Identifier,
    purpose: OtpPurpose,
    meta: RequestMeta,
    deliver: (tx: IdentityTx) => Promise<boolean>,
  ): R<{ challengeId: string; expiresAt: string }> {
    const now = this.now();
    const identifierHash = this.d.hasher.hmac(identifierKey(identifier));
    const issued = await abortable(() =>
      this.d.uow.run({ tenantId: null }, async (tx) => {
        must(canIssueOtp(await tx.otps.countSince(identifierHash, new Date(now.getTime() - 3600_000))));
        const code = this.d.random.otpCode(OTP_POLICY.digits);
        const ch = newChallenge(
          this.d.ids.next(),
          identifierHash,
          purpose,
          this.d.hasher.hmac(`${purpose}:${code}`),
          now,
        );
        await tx.otps.insert(ch);
        return ok({ ch, code, send: await deliver(tx) });
      }),
    );
    if (!issued.ok) return issued;
    // I7 slice 5 (OQ-343): after the commit; the challenge is the issuance (a new code is a new challenge). R32 M2: submitted, never
    // awaited, so a known and an unknown identifier do the same awaited work (no timing oracle, BR-ACC-03).
    if (issued.value.send) {
      const { code, ch } = issued.value;
      this.background.submit(() =>
        this.d.otpSender.send(identifier, code, purpose, { challengeId: ch.id, expiresAt: ch.expiresAt }),
      );
    }
    void meta;
    return ok({ challengeId: issued.value.ch.id, expiresAt: issued.value.ch.expiresAt.toISOString() });
  }

  /** Verify a code inside `tx` (row-locked, BR-ACC-03 attempts). The attempt is persisted even on failure. */
  async verifyChallenge(challengeId: string, identifier: Identifier, purpose: OtpPurpose, code: string): R<true> {
    const now = this.now();
    // Attempt counting must survive a failed verification, so it runs in its own committed transaction.
    return this.d.uow.run({ tenantId: null }, async (tx) => {
      const ch = await tx.otps.lock(challengeId);
      if (!ch || !this.d.hasher.equals(ch.identifierHash, this.d.hasher.hmac(identifierKey(identifier)))) {
        return err(appError(AppErrorCodes.OTP_INVALID, 'This code is not valid'));
      }
      const outcome = attemptOtp(
        ch,
        purpose,
        this.d.hasher.equals(ch.codeHash, this.d.hasher.hmac(`${purpose}:${code}`)),
        now,
      );
      await tx.otps.update(outcome.challenge);
      return outcome.result;
    });
  }

  /** IAM-01: sign in with mobile/email + OTP. A successful OTP also verifies the identifier (IAM-01). */
  async loginWithOtp(
    input: {
      challengeId: string;
      mobile?: string | null;
      email?: string | null;
      code: string;
      totp?: string | null;
      device: DeviceInput;
    },
    meta: RequestMeta,
  ): R<AuthTokens> {
    const parsed = parseIdentifier(input);
    if (!parsed.ok) return parsed;
    const verified = await this.verifyChallenge(input.challengeId, parsed.value, 'login', input.code);
    if (!verified.ok) return verified;
    return abortable(() =>
      this.d.uow.run({ tenantId: null }, async (tx) => {
        const user = await tx.users.findByIdentifier(parsed.value);
        if (!user || user.status !== 'active') return err(invalidCredentials());
        must(this.checkMfa(user, input.totp));
        const updated = markVerified(recordSuccessfulLogin(user), parsed.value, this.now());
        if (updated !== user) await tx.users.update(updated, user.version);
        return ok(await this.startSession(tx, updated, input.device, 'otp', meta));
      }),
    );
  }

  /** IAM-01: email + password (Argon2id, lockout NFR-07). Email must be verified first (IAM-01). */
  async loginWithPassword(
    input: { email: string; password: string; totp?: string | null; device: DeviceInput },
    meta: RequestMeta,
  ): R<AuthTokens> {
    const parsed = parseIdentifier({ email: input.email });
    if (!parsed.ok) return err(invalidCredentials());
    const now = this.now();
    const outcome = await this.d.uow.run({ tenantId: null }, async (tx) => {
      // M5: lock the row so parallel guesses each count toward the lockout threshold.
      const user = await tx.users.lockByIdentifier(parsed.value);
      if (!user || user.status !== 'active' || !user.passwordHash) {
        // Equalise timing with the verify path so response time does not reveal accounts.
        await this.d.passwords.verify(await this.timingHash(), input.password).catch(() => false);
        await this.auditLogin(tx, null, false, 'unknown_or_no_password', meta);
        return err(invalidCredentials());
      }
      if (isLocked(user, now)) {
        await this.auditLogin(tx, user, false, 'locked', meta);
        return err(
          appError(AppErrorCodes.ACCOUNT_LOCKED, 'Too many failed attempts; try again later or sign in with a code'),
        );
      }
      if (!(await this.d.passwords.verify(user.passwordHash, input.password))) {
        await tx.users.update(recordFailedLogin(user, now), user.version);
        await this.auditLogin(tx, user, false, 'bad_password', meta);
        return err(invalidCredentials());
      }
      if (!user.emailVerifiedAt)
        return err(
          appError(AppErrorCodes.UNVERIFIED_IDENTIFIER, 'Verify your email with a code before using a password'),
        );
      const mfa = this.checkMfa(user, input.totp);
      if (!mfa.ok) {
        // M6: a wrong authenticator code counts as a failed attempt (a missing one does not).
        if (input.totp) {
          await tx.users.update(recordFailedLogin(user, now), user.version);
          await this.auditLogin(tx, user, false, 'bad_totp', meta);
        }
        return mfa;
      }
      const updated = recordSuccessfulLogin(user);
      if (updated !== user) await tx.users.update(updated, user.version);
      return ok(await this.startSession(tx, updated, input.device, 'password', meta));
    });
    return outcome;
  }

  /** IAM-07: rotate the refresh token; a reused token revokes the whole session (reuse detection). */
  async refresh(refreshToken: string, meta: RequestMeta): R<AuthTokens> {
    const hash = this.d.hasher.sha256(refreshToken);
    const now = this.now();
    return this.d.uow.run({ tenantId: null }, async (tx) => {
      const record = await tx.sessions.lockRefreshToken(hash);
      if (!record) return sessionRevoked();
      const session = await tx.sessions.lock(record.sessionId);
      const decision = decideRefresh(record, session, now);
      if (decision.kind === 'reject') return sessionRevoked();
      if (decision.kind === 'reuse') {
        await tx.sessions.update(revokeSession(decision.session, 'reuse_detected'));
        await tx.audit.record({
          action: 'identity.session.reuse-detected',
          entityType: 'session',
          entityId: decision.session.id,
          tenantId: null,
          propertyId: null,
          actorUserId: decision.session.userId,
          actorKind: 'user',
          meta,
          after: { sessionId: decision.session.id },
        });
        return sessionRevoked();
      }
      await tx.sessions.markRotated(hash, now);
      await tx.sessions.update(decision.session);
      await tx.devices.touch(decision.session.deviceId, now, null);
      const next = this.d.random.token(32);
      await tx.sessions.insertRefreshToken({
        hash: this.d.hasher.sha256(next),
        sessionId: decision.session.id,
        issuedAt: now,
        rotatedAt: null,
      });
      return ok(await this.tokensFor(decision.session, next));
    });
  }

  // ---------------- Sessions & devices (IAM-07, API-02) ----------------

  async logout(actor: Actor, meta: RequestMeta): R<true> {
    return this.d.uow.run({ tenantId: null }, async (tx) => {
      const s = await tx.sessions.get(actor.sessionId);
      if (s) await tx.sessions.update(revokeSession(s, 'logout'));
      await this.auditSession(tx, actor, 'identity.session.logged-out', { sessionId: actor.sessionId }, meta);
      return ok(true);
    });
  }

  async logoutAll(actor: Actor, meta: RequestMeta): R<{ revoked: number }> {
    return this.d.uow.run({ tenantId: null }, async (tx) => {
      const revoked = await tx.sessions.revokeForUser(actor.userId, 'logout_all');
      await this.auditSession(tx, actor, 'identity.session.logged-out-all', { revoked }, meta);
      return ok({ revoked });
    });
  }

  async listSessions(actor: Actor): R<
    Array<{
      id: string;
      deviceId: string;
      current: boolean;
      createdAt: string;
      lastUsedAt: string;
      tenantId: string | null;
    }>
  > {
    const list = await this.d.uow.run({ tenantId: null }, (tx) =>
      tx.sessions.listActiveForUser(actor.userId, this.now()),
    );
    return ok(
      list.map((s) => ({
        id: s.id,
        deviceId: s.deviceId,
        current: s.id === actor.sessionId,
        createdAt: s.createdAt.toISOString(),
        lastUsedAt: s.lastUsedAt.toISOString(),
        tenantId: s.tenantId,
      })),
    );
  }

  async revokeSessionById(actor: Actor, sessionId: string, meta: RequestMeta): R<true> {
    return this.d.uow.run({ tenantId: null }, async (tx) => {
      const s = await tx.sessions.get(sessionId);
      if (!s || s.userId !== actor.userId) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
      await tx.sessions.update(revokeSession(s, 'session_signed_out'));
      await this.auditSession(tx, actor, 'identity.session.revoked', { sessionId }, meta);
      return ok(true);
    });
  }

  async listDevices(actor: Actor): R<Device[]> {
    return ok(
      (await this.d.uow.run({ tenantId: null }, (tx) => tx.devices.listForUser(actor.userId))).filter(
        (d) => !d.revokedAt,
      ),
    );
  }

  /** API-02: per-device sign-out revokes the device's sessions. */
  async revokeDevice(actor: Actor, deviceId: string, meta: RequestMeta): R<{ revoked: number }> {
    return this.d.uow.run({ tenantId: null }, async (tx) => {
      const dev = await tx.devices.get(deviceId);
      if (!dev || dev.userId !== actor.userId) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
      await tx.devices.revoke(deviceId, this.now());
      const revoked = await tx.sessions.revokeForUser(actor.userId, 'device_signed_out', { deviceId });
      await this.auditSession(tx, actor, 'identity.device.signed-out', { deviceId, revoked }, meta);
      return ok({ revoked });
    });
  }

  // ---------------- Context (IAM-06, ORG-08) ----------------

  async contexts(actor: Actor): R<{ contexts: ContextOption[]; platformAdmin: boolean }> {
    const [assignments, platformAdmin] = await this.d.uow.run(
      { tenantId: null, userId: actor.userId },
      async (tx) =>
        [
          await tx.assignments.listActiveForUser(actor.userId),
          await tx.platformAdmins.isPlatformAdmin(actor.userId),
        ] as const,
    );
    return ok({ contexts: contextsFrom(assignments), platformAdmin });
  }

  /** IAM-06: switch tenant/property (or the platform console) without signing out. */
  async switchContext(
    actor: Actor,
    target: { tenantId?: string | null; propertyId?: string | null; scope?: 'tenant' | 'platform' },
    meta: RequestMeta,
  ): R<{ accessToken: string; accessTokenExpiresAt: string; context: AuthTokens['context'] }> {
    const scope = target.scope ?? 'tenant';
    const tenantId = scope === 'platform' ? null : (target.tenantId ?? null);
    const propertyId = scope === 'platform' ? null : (target.propertyId ?? null);
    if (scope === 'tenant' && !tenantId)
      return err(
        domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [
          { field: 'tenantId', message: 'is required' },
        ]),
      );
    const allowed = await this.d.uow.run({ tenantId: null, userId: actor.userId }, async (tx) => {
      if (scope === 'platform') return tx.platformAdmins.isPlatformAdmin(actor.userId);
      return canEnterContext(
        contextsFrom(await tx.assignments.listActiveForUser(actor.userId)),
        tenantId as string,
        propertyId,
      );
    });
    if (!allowed) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    if (tenantId) {
      const user = await this.d.uow.run({ tenantId: null }, (tx) => tx.users.get(actor.userId));
      if (await this.mfaEnrolmentRequired(user, actor.userId, tenantId))
        return err(
          appError(
            AppErrorCodes.MFA_REQUIRED,
            'This organisation requires two-factor authentication; set it up first',
            [{ enrollmentRequired: true }],
          ),
        );
    }
    return this.d.uow.run({ tenantId, userId: actor.userId }, async (tx) => {
      const s = await tx.sessions.lock(actor.sessionId);
      if (!s || !isSessionUsable(s, this.now())) return sessionRevoked();
      const next = withContext(s, tenantId, propertyId, scope);
      await tx.sessions.update(next);
      await tx.audit.record({
        action: 'identity.session.context-switched',
        entityType: 'session',
        entityId: s.id,
        tenantId,
        propertyId,
        actorUserId: actor.userId,
        actorKind: scope === 'platform' ? 'platform_admin' : 'user',
        meta,
        after: { tenantId, propertyId, scope },
      });
      const t = await this.d.tokens.issue({ sub: actor.userId, sid: s.id, tid: tenantId, pid: propertyId, scp: scope });
      return ok({
        accessToken: t.token,
        accessTokenExpiresAt: t.expiresAt.toISOString(),
        context: { tenantId, propertyId, scope },
      });
    });
  }

  // ---------------- Passwords (IAM-02, NFR-07) ----------------

  async confirmPasswordReset(
    input: { challengeId: string; mobile?: string | null; email?: string | null; code: string; newPassword: string },
    meta: RequestMeta,
  ): R<true> {
    const parsed = parseIdentifier(input);
    if (!parsed.ok) return parsed;
    const verified = await this.verifyChallenge(input.challengeId, parsed.value, 'password_reset', input.code);
    if (!verified.ok) return verified;
    return abortable(() =>
      this.d.uow.run({ tenantId: null }, async (tx) => {
        const user = await tx.users.findByIdentifier(parsed.value);
        if (!user) return err(appError(AppErrorCodes.OTP_INVALID, 'This code is not valid'));
        const pw = must(validatePassword(input.newPassword, [user.email, user.mobile]));
        const next: User = {
          ...markVerified(user, parsed.value, this.now()),
          passwordHash: await this.d.passwords.hash(pw),
          failedLoginCount: 0,
          failedLoginWindowStart: null,
          lockedUntil: null,
        };
        await tx.users.update({ ...next, version: user.version + 1 }, user.version);
        const revoked = await tx.sessions.revokeForUser(user.id, 'password_changed');
        await tx.audit.record({
          action: 'identity.user.password-reset',
          entityType: 'user',
          entityId: user.id,
          tenantId: null,
          propertyId: null,
          actorUserId: user.id,
          actorKind: 'user',
          meta,
          after: { revokedSessions: revoked },
        });
        return ok(true as const);
      }),
    );
  }

  async changePassword(actor: Actor, current: string | null, next: string, meta: RequestMeta): R<true> {
    return abortable(() =>
      this.d.uow.run({ tenantId: null }, async (tx) => {
        const user = await tx.users.get(actor.userId);
        if (!user) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
        if (user.passwordHash && !(current && (await this.d.passwords.verify(user.passwordHash, current))))
          return err(invalidCredentials());
        const pw = must(validatePassword(next, [user.email, user.mobile]));
        await tx.users.update(
          { ...user, passwordHash: await this.d.passwords.hash(pw), version: user.version + 1 },
          user.version,
        );
        await tx.sessions.revokeForUser(user.id, 'password_changed', { exceptSessionId: actor.sessionId });
        await tx.audit.record({
          action: 'identity.user.password-changed',
          entityType: 'user',
          entityId: user.id,
          tenantId: null,
          propertyId: null,
          actorUserId: user.id,
          actorKind: 'user',
          meta,
        });
        return ok(true as const);
      }),
    );
  }

  // ---------------- 2FA (IAM-08, flag iam.mfa) ----------------

  async mfaEnroll(actor: Actor): R<{ secret: string; otpauthUri: string }> {
    const user = await this.d.uow.run({ tenantId: null }, (tx) => tx.users.get(actor.userId));
    if (!user) return err(domainError(AppErrorCodes.NOT_FOUND, 'Not found'));
    if (user.mfaEnabled) return err(domainError(AppErrorCodes.CONFLICT, 'Two-factor authentication is already on'));
    const secret = this.d.totp.newSecret();
    await this.d.uow.run({ tenantId: null }, (tx) =>
      tx.users.update({ ...user, mfaSecretEnc: this.d.totp.seal(secret), version: user.version + 1 }, user.version),
    );
    return ok({ secret, otpauthUri: this.d.totp.otpauthUri(secret, user.email ?? user.mobile ?? user.id) });
  }

  async mfaActivate(actor: Actor, code: string, meta: RequestMeta): R<true> {
    return this.d.uow.run({ tenantId: null }, async (tx) => {
      const user = await tx.users.get(actor.userId);
      if (!user?.mfaSecretEnc) return err(domainError(AppErrorCodes.INVALID_STATE, 'Start enrolment first'));
      if (!this.d.totp.verify(this.d.totp.open(user.mfaSecretEnc), code, this.now()))
        return err(appError(AppErrorCodes.OTP_INVALID, 'This code is not valid'));
      await tx.users.update({ ...user, mfaEnabled: true, version: user.version + 1 }, user.version);
      await tx.audit.record({
        action: 'identity.user.mfa-enabled',
        entityType: 'user',
        entityId: user.id,
        tenantId: null,
        propertyId: null,
        actorUserId: user.id,
        actorKind: 'user',
        meta,
      });
      return ok(true);
    });
  }

  // ---------------- internals ----------------

  /** IAM-08: does this tenant require 2FA for staff (flag on, setting on) that this staff user has not set up? */
  private async mfaEnrolmentRequired(user: User | null, userId: string, tenantId: string): Promise<boolean> {
    if (user?.mfaEnabled) return false;
    const settings = await this.d.tenancy.tenantSettings(tenantId);
    if (!settings?.mfaRequiredForStaff || !(await this.d.tenancy.flagEnabled(tenantId, 'iam.mfa'))) return false;
    const grants = await this.d.uow.run({ tenantId, userId }, (tx) =>
      tx.assignments.listActiveForUserInTenant(userId, tenantId),
    );
    return grants.some((a) => a.role !== 'CONSUMER');
  }

  private checkMfa(user: User, totp: string | null | undefined): Result<true, DomainError> {
    if (!user.mfaEnabled) return ok(true);
    if (!totp) return err(appError(AppErrorCodes.MFA_REQUIRED, 'Enter the code from your authenticator app'));
    if (!user.mfaSecretEnc || !this.d.totp.verify(this.d.totp.open(user.mfaSecretEnc), totp, this.now()))
      return err(invalidCredentials());
    return ok(true);
  }

  /** Create device + session + first refresh token; auto-select the context when there is exactly one. */
  async startSession(
    tx: IdentityTx,
    user: User,
    device: DeviceInput,
    method: string,
    meta: RequestMeta,
  ): Promise<AuthTokens> {
    const now = this.now();
    const dev: Device = {
      id: this.d.ids.next(),
      userId: user.id,
      platform: device.platform,
      appVersion: device.appVersion ?? null,
      name: device.name?.slice(0, 100) ?? null,
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
    };
    await tx.devices.insert(dev);
    let session = newSession(this.d.ids.next(), user.id, dev.id, now);
    const options = contextsFrom(await this.assignmentsOf(user.id));
    // IAM-08: a tenant that requires 2FA for staff is never auto-entered by a user without it; they
    // must enrol first (the switch endpoint explains how).
    if (options.length === 1 && options[0] && !(await this.mfaEnrolmentRequired(user, user.id, options[0].tenantId))) {
      const only = options[0];
      session = withContext(
        session,
        only.tenantId,
        !only.tenantWide && only.propertyIds.length === 1 ? (only.propertyIds[0] ?? null) : null,
        'tenant',
      );
    }
    await tx.sessions.insert(session);
    const refresh = this.d.random.token(32);
    await tx.sessions.insertRefreshToken({
      hash: this.d.hasher.sha256(refresh),
      sessionId: session.id,
      issuedAt: now,
      rotatedAt: null,
    });
    await this.auditLogin(tx, user, true, method, meta, session);
    return this.tokensFor(session, refresh);
  }

  private async assignmentsOf(userId: string) {
    return this.d.uow.run({ tenantId: null, userId }, (tx) => tx.assignments.listActiveForUser(userId));
  }

  private async tokensFor(s: Session, refresh: string): Promise<AuthTokens> {
    const t = await this.d.tokens.issue({ sub: s.userId, sid: s.id, tid: s.tenantId, pid: s.propertyId, scp: s.scope });
    return {
      accessToken: t.token,
      accessTokenExpiresAt: t.expiresAt.toISOString(),
      refreshToken: refresh,
      sessionId: s.id,
      userId: s.userId,
      context: { tenantId: s.tenantId, propertyId: s.propertyId, scope: s.scope },
    };
  }

  private async auditLogin(
    tx: IdentityTx,
    user: User | null,
    success: boolean,
    method: string,
    meta: RequestMeta,
    session?: Session,
  ) {
    await tx.audit.record({
      action: success ? 'identity.login.succeeded' : 'identity.login.failed',
      entityType: 'user',
      entityId: user?.id ?? null,
      tenantId: null,
      propertyId: null,
      actorUserId: user?.id ?? null,
      actorKind: user ? 'user' : 'anonymous',
      meta,
      after: { method, sessionId: session?.id ?? null },
    });
  }

  private async auditSession(
    tx: IdentityTx,
    actor: Actor,
    action: string,
    after: Record<string, unknown>,
    meta: RequestMeta,
  ) {
    await tx.audit.record({
      action,
      entityType: 'session',
      entityId: actor.sessionId,
      tenantId: null,
      propertyId: null,
      actorUserId: actor.userId,
      actorKind: 'user',
      meta,
      after,
    });
  }
}
