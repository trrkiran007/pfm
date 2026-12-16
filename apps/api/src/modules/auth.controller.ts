import { Body, Controller, Header, HttpCode, Inject, Post } from '@nestjs/common';
import type { RequestMeta } from '@propsquare/application-kernel';
import {
  ContextSwitchBody,
  InvitationAcceptBody,
  InvitationTokenBody,
  MfaActivateBody,
  OtpLoginBody,
  OtpRequestBody,
  PasswordLoginBody,
  PasswordResetConfirmBody,
  RefreshBody,
} from '@propsquare/contracts';
import type { Actor } from '@propsquare/shared-kernel';
import { SERVICES, type AppServices } from '../composition/tokens';
import { CurrentActor, Meta, Public } from '../http/decorators';
import { NO_STORE, parse, unwrap } from '../http/result';

/** IAM-01..03, IAM-06..08, BR-ACC-03 (ADR-0013). */
@Controller({ version: '1' })
export class AuthController {
  constructor(@Inject(SERVICES) private readonly s: AppServices) {}

  @Public()
  @Post('auth/otp/request')
  @HttpCode(200)
  async requestOtp(@Body() body: unknown, @Meta() meta: RequestMeta) {
    const b = parse(OtpRequestBody, body);
    return unwrap(await this.s.auth.requestOtp(b, b.purpose ?? 'login', meta));
  }

  @Public()
  @Post('auth/otp/verify')
  @Header('Cache-Control', NO_STORE)
  @HttpCode(200)
  async otpLogin(@Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.auth.loginWithOtp(parse(OtpLoginBody, body), meta));
  }

  @Public()
  @Post('auth/login')
  @Header('Cache-Control', NO_STORE)
  @HttpCode(200)
  async login(@Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.auth.loginWithPassword(parse(PasswordLoginBody, body), meta));
  }

  @Public()
  @Post('auth/refresh')
  @Header('Cache-Control', NO_STORE)
  @HttpCode(200)
  async refresh(@Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.auth.refresh(parse(RefreshBody, body).refreshToken, meta));
  }

  @Public()
  @Post('auth/password/reset/request')
  @HttpCode(200)
  async resetRequest(@Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(
      await this.s.auth.requestOtp(parse(OtpRequestBody.omit({ purpose: true }), body), 'password_reset', meta),
    );
  }

  @Public()
  @Post('auth/password/reset/confirm')
  @HttpCode(200)
  async resetConfirm(@Body() body: unknown, @Meta() meta: RequestMeta) {
    unwrap(await this.s.auth.confirmPasswordReset(parse(PasswordResetConfirmBody, body), meta));
    return { ok: true as const };
  }

  @Public()
  @Post('invitations/otp')
  @HttpCode(200)
  async invitationOtp(@Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.access.requestInvitationOtp(parse(InvitationTokenBody, body).token, meta));
  }

  @Public()
  @Post('invitations/accept')
  @Header('Cache-Control', NO_STORE)
  @HttpCode(200)
  async accept(@Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.access.accept(parse(InvitationAcceptBody, body), meta));
  }

  @Post('auth/logout')
  @HttpCode(200)
  async logout(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    unwrap(await this.s.auth.logout(actor, meta));
    return { ok: true as const };
  }

  @Post('auth/logout-all')
  @HttpCode(200)
  async logoutAll(@CurrentActor() actor: Actor, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.auth.logoutAll(actor, meta));
  }

  @Post('auth/context')
  @Header('Cache-Control', NO_STORE)
  @HttpCode(200)
  async switchContext(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    return unwrap(await this.s.auth.switchContext(actor, parse(ContextSwitchBody, body), meta));
  }

  @Post('auth/mfa/enroll')
  @Header('Cache-Control', NO_STORE)
  @HttpCode(200)
  async mfaEnroll(@CurrentActor() actor: Actor) {
    await this.requireMfaFlag(actor);
    return unwrap(await this.s.auth.mfaEnroll(actor));
  }

  @Post('auth/mfa/activate')
  @HttpCode(200)
  async mfaActivate(@CurrentActor() actor: Actor, @Body() body: unknown, @Meta() meta: RequestMeta) {
    await this.requireMfaFlag(actor);
    unwrap(await this.s.auth.mfaActivate(actor, parse(MfaActivateBody, body).code, meta));
    return { ok: true as const };
  }

  /** IAM-08 is behind flag `iam.mfa` (Q-12); enrolment is allowed from any context of a tenant with the flag on. */
  private async requireMfaFlag(actor: Actor) {
    const tenantId = actor.activeTenantId ?? actor.grants[0]?.tenantId;
    if (tenantId && !(await this.s.tenancyQueries.getFlags(tenantId))['iam.mfa']) {
      unwrap({ ok: false, error: { code: 'FEATURE_DISABLED', message: 'This feature is not enabled' } });
    }
  }
}
