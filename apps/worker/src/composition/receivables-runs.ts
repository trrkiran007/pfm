// The receivables run services of the worker (I4 slice 6, BIL-06, R-01, m7): the scheduler and the reconciliation are built here,
// over the worker's receivables deps and the alert sink. This is the only worker code that imports the actor-less system entry
// point of the receivables context (CLAUDE.md sections 4 and 5); the run jobs take the built services and never the classes.
import type { ReceivablesDeps } from '@propsquare/application-receivables';
import {
  InvoiceReconciliation,
  InvoiceRunScheduler,
  type ReconciliationAlertSink,
} from '@propsquare/application-receivables/system-entry';
import type { ReceivablesRunServices } from '../receivables/run-jobs';

export function receivablesRunServices(deps: ReceivablesDeps, alerts: ReconciliationAlertSink): ReceivablesRunServices {
  return {
    scheduler: new InvoiceRunScheduler(deps, alerts),
    reconciliation: new InvoiceReconciliation({
      uow: deps.uow,
      ids: deps.ids,
      clock: deps.clock,
      properties: deps.properties,
      alerts,
    }),
  };
}
