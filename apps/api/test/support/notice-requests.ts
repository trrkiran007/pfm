import type { NotificationRequest, NotificationRequestWriter } from '@propsquare/application-kernel';

/**
 * I7 slice 3 (ADR-0018 M4, OQ-342): the I3 to I6 notifiers no longer call a notification port; each writes a notice request
 * through its unit of work's writer into its own outbox, in its transaction. This wraps a unit of work (bookings or receivables)
 * so that each request is also handed to `onRequest` before the real writer appends it; the tests that observed the port's
 * deliveries observe these requests instead (A15). The delivery of each request is proven in the worker pipeline suite.
 */
type Writer = { readonly notifications: NotificationRequestWriter };
type Run = (scope: unknown, fn: (tx: Writer) => Promise<unknown>) => Promise<unknown>;

export function recordingRequests<U extends object>(uow: U, onRequest: (r: NotificationRequest) => void): U {
  return new Proxy(uow, {
    get(target, prop, receiver) {
      if (prop === 'run') {
        const run = (Reflect.get(target, prop, receiver) as Run).bind(target);
        return (scope: unknown, fn: (tx: Writer) => Promise<unknown>) =>
          run(scope, (tx) =>
            fn({
              ...tx,
              notifications: {
                request: async (r: NotificationRequest) => {
                  onRequest(r);
                  await tx.notifications.request(r);
                },
              },
            }),
          );
      }
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
