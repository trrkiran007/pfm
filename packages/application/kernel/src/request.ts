/** Where a request came from, for audit (ADM-01 "who, when, from where"). */
export interface RequestMeta {
  readonly requestId: string;
  readonly ip: string | null;
  readonly userAgent: string | null;
}

export const systemRequest = (requestId: string): RequestMeta => ({ requestId, ip: null, userAgent: null });
