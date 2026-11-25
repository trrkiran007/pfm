import { chargeHeadValues } from '@propsquare/domain-receivables';
import type { IdGenerator } from '@propsquare/shared-kernel';
import type { ReceivablesTx, TemplateChargeHead } from './ports';

/**
 * BIL-01 / m3: the template's default charge heads, copied at a property's first billing setup. Shared by the billing
 * settings write (the only caller). A template entry that the domain refuses (a bad tax code, an out-of-range rate) or
 * that repeats an earlier name is skipped and counted, so the copy never blocks the settings PATCH. Nothing is copied when
 * the property already has a live head.
 */
export interface TemplateCopyResult {
  readonly copied: number;
  readonly skipped: number;
}

export async function copyTemplateChargeHeads(
  ids: IdGenerator,
  tx: ReceivablesTx,
  scope: { readonly tenantId: string; readonly propertyId: string; readonly userId: string | null },
  template: readonly TemplateChargeHead[],
): Promise<TemplateCopyResult> {
  if (template.length === 0) return { copied: 0, skipped: 0 };
  if ((await tx.chargeHeads.listLive()).length > 0) return { copied: 0, skipped: 0 };
  let copied = 0;
  let skipped = 0;
  const names = new Set<string>();
  for (const t of template) {
    const values = chargeHeadValues({
      name: t.name,
      taxRateBp: t.taxRateBp,
      hsnSac: t.taxCode,
      ledgerCode: null,
      allocationPriority: copied + 1,
    });
    const key = t.name.trim().toLowerCase();
    if (!values.ok || names.has(key)) {
      skipped += 1;
      continue;
    }
    names.add(key);
    copied += 1;
    await tx.chargeHeads.insert(
      {
        id: ids.next(),
        tenantId: scope.tenantId,
        propertyId: scope.propertyId,
        ...values.value,
        version: 1,
        deletedAt: null,
      },
      scope.userId,
    );
  }
  return { copied, skipped };
}
