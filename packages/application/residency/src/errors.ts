import { appError, AppErrorCodes } from '@propsquare/application-kernel';
import { domainError } from '@propsquare/shared-kernel';

/** Residency error answers shared by the use cases (presentation maps codes to HTTP statuses). */
export const versionConflict = () =>
  appError(AppErrorCodes.VERSION_CONFLICT, 'The record was changed by someone else; reload and retry');

export const invalid = (field: string, message: string) =>
  domainError(AppErrorCodes.VALIDATION_FAILED, 'Validation failed', [{ field, message }]);

export const notFound = () => domainError(AppErrorCodes.NOT_FOUND, 'Not found');

export const planLimit = (limit: number) =>
  appError(AppErrorCodes.PLAN_LIMIT_REACHED, `The plan allows at most ${limit} members`, [{ limit }]);

export const invalidState = (message: string) => appError(AppErrorCodes.INVALID_STATE, message);

export const conflict = (message: string) => appError(AppErrorCodes.CONFLICT, message);

export const featureDisabled = () =>
  appError(AppErrorCodes.FEATURE_DISABLED, 'Family invitations are not enabled for this tenant');

export const rateLimited = () =>
  appError(AppErrorCodes.RATE_LIMITED, 'Too many join requests; try again later', [{ window: '1h', limit: 5 }]);
