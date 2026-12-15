'use client';

import { useEffect, useState } from 'react';
import type { ResponseOf } from '@propsquare/contracts/client';
import { api } from './api';
import { useSession } from './session';

export type PropertyItem = ResponseOf<'/api/v1/properties', 'get'>['items'][number];
export type ModuleName = 'amenities' | 'booking' | 'billing' | 'communications';

export interface ActiveProperty {
  readonly propertyId: string | null;
  readonly status: 'idle' | 'loading' | 'ready' | 'error';
  readonly property: PropertyItem | null;
  readonly timezone: string;
  /** ORG-04: the module is switched on for the active property. False until the property is known. */
  enabled(module: ModuleName): boolean;
}

/** The property selected in the context switcher, with its module switches (include=modules). */
export function useActiveProperty(): ActiveProperty {
  const { me } = useSession();
  const propertyId = me?.context.propertyId ?? null;
  const [state, setState] = useState<{ status: ActiveProperty['status']; property: PropertyItem | null }>({
    status: 'idle',
    property: null,
  });

  useEffect(() => {
    if (!propertyId) {
      setState({ status: 'idle', property: null });
      return;
    }
    let cancelled = false;
    setState((s) => ({ ...s, status: 'loading' }));
    void api.GET('/api/v1/properties', { params: { query: { include: 'modules' } } }).then(({ data }) => {
      if (cancelled) return;
      if (!data) return setState({ status: 'error', property: null });
      const property = data.items.find((p) => p.id === propertyId) ?? null;
      setState({ status: property ? 'ready' : 'error', property });
    });
    return () => {
      cancelled = true;
    };
  }, [propertyId]);

  return {
    propertyId,
    status: state.status,
    property: state.property,
    timezone: state.property?.timezone ?? 'Asia/Kolkata',
    enabled: (module) => state.property?.modules?.[module] === true,
  };
}
