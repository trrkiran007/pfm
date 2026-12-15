'use client';

import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { AUDIENCE_KINDS, OCCUPANCY_TYPES, listReadState, missingPicks } from '../lib/communications';
import { t } from '../lib/i18n';
import { ReadStates, useLatestRead } from './communications-ui';
import { Button } from './ui';

type Kind = (typeof AUDIENCE_KINDS)[number];
type Choice = { id: string; label: string };

/**
 * COM-04 (OQ-326, OQ-327): the audience builder. The choices come from the server's lists (structure nodes, unit types, members);
 * who is in the audience and how many is computed only by the server's audience preview.
 */
export function AudienceBuilder({
  propertyId,
  kind,
  picked,
  onChange,
  disabled,
}: {
  propertyId: string;
  kind: Kind;
  picked: readonly string[];
  onChange: (kind: Kind, picked: string[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="flex flex-col gap-2 text-sm" disabled={disabled}>
      <legend className="mb-1 font-medium">{t('comms.audience.title')}</legend>
      <label className="flex max-w-xs flex-col gap-1">
        <span>{t('comms.audience.kind')}</span>
        <select
          className="rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
          value={kind}
          onChange={(e) => onChange(e.target.value as Kind, [])}
        >
          {AUDIENCE_KINDS.map((k) => (
            <option key={k} value={k}>
              {t(`comms.audience.kinds.${k}`)}
            </option>
          ))}
        </select>
      </label>
      {kind === 'structure_nodes' && (
        <Choices propertyId={propertyId} source="nodes" picked={picked} onToggle={(ids) => onChange(kind, ids)} />
      )}
      {kind === 'unit_types' && (
        <Choices propertyId={propertyId} source="types" picked={picked} onToggle={(ids) => onChange(kind, ids)} />
      )}
      {kind === 'members' && (
        <Choices propertyId={propertyId} source="members" picked={picked} onToggle={(ids) => onChange(kind, ids)} />
      )}
      {kind === 'occupancy_types' && (
        <div className="flex flex-wrap gap-3">
          {OCCUPANCY_TYPES.map((o) => (
            <label key={o} className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={picked.includes(o)}
                onChange={(e) => onChange(kind, e.target.checked ? [...picked, o] : picked.filter((x) => x !== o))}
              />
              <span>{t(`comms.audience.occupancy.${o}`)}</span>
            </label>
          ))}
        </div>
      )}
      {kind === 'defaulters' && <p>{t('comms.audience.defaultersHelp')}</p>}
    </fieldset>
  );
}

function Choices({
  propertyId,
  source,
  picked,
  onToggle,
}: {
  propertyId: string;
  source: 'nodes' | 'types' | 'members';
  picked: readonly string[];
  onToggle: (ids: string[]) => void;
}) {
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  const [rows, setRows] = useState<Choice[]>([]);
  // R64 m9: towers and unit types are unpaged lists (the whole list in one answer); members page with "Show more" and search.
  const read = useLatestRead<{ items: Choice[]; next: string | null }>(async () => {
    if (source === 'nodes') {
      const r = await api.GET('/api/v1/properties/{propertyId}/structure-nodes', { params: { path: { propertyId } } });
      return r.data
        ? { data: { items: r.data.items.map((n) => ({ id: n.id, label: n.name })), next: null } }
        : { error: r.error };
    }
    if (source === 'types') {
      const r = await api.GET('/api/v1/properties/{propertyId}/unit-types', { params: { path: { propertyId } } });
      return r.data
        ? { data: { items: r.data.items.map((n) => ({ id: n.id, label: n.name })), next: null } }
        : { error: r.error };
    }
    const r = await api.GET('/api/v1/properties/{propertyId}/members', {
      params: { path: { propertyId }, query: { limit: 50, ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) } },
    });
    return r.data
      ? {
          data: {
            items: r.data.items.map((n) => ({ id: n.id, label: n.name })),
            next: r.data.pageInfo.hasNextPage ? (r.data.pageInfo.nextCursor ?? null) : null,
          },
        }
      : { error: r.error };
  }, [propertyId, source, q, cursor]);
  useEffect(() => setRows([]), [propertyId, source, q]);
  useEffect(() => {
    if (read.data) setRows((prev) => (cursor ? [...prev, ...read.data!.items] : read.data!.items));
  }, [read.data, cursor]);
  // R64 m9: a member picked earlier but not on the loaded pages is still shown (by its own read) and can be removed.
  const missing = source === 'members' ? missingPicks(picked, rows) : [];
  const others = useLatestRead<Choice[]>(
    missing.length === 0
      ? null
      : async () => {
          const found = await Promise.all(
            missing.map((memberId) =>
              api.GET('/api/v1/properties/{propertyId}/members/{memberId}', {
                params: { path: { propertyId, memberId } },
              }),
            ),
          );
          return { data: missing.map((id, i) => ({ id, label: found[i]?.data?.name ?? id })) };
        },
    [propertyId, missing.join(',')],
  );
  const toggle = (id: string, on: boolean) => onToggle(on ? [...picked, id] : picked.filter((x) => x !== id));
  return (
    <div className="flex flex-col gap-2">
      {source === 'members' && (
        <label className="flex max-w-xs flex-col gap-1">
          <span>{t('comms.audience.search')}</span>
          <input
            className="rounded-md border border-slate-300 px-3 py-2 dark:border-slate-700 dark:bg-slate-900"
            value={q}
            onChange={(e) => {
              setCursor(null);
              setQ(e.target.value);
            }}
          />
        </label>
      )}
      <ReadStates
        state={listReadState({ rows: rows.length, appending: cursor !== null, state: read.state })}
        error={read.error}
        empty={rows.length === 0}
        onReload={read.reload}
      >
        <div className="flex max-h-60 flex-col gap-1 overflow-y-auto">
          {rows.map((i) => (
            <label key={i.id} className="flex items-center gap-2">
              <input type="checkbox" checked={picked.includes(i.id)} onChange={(e) => toggle(i.id, e.target.checked)} />
              <span className="break-words">{i.label}</span>
            </label>
          ))}
        </div>
        {read.data?.next && (
          <div>
            <Button variant="secondary" onClick={() => setCursor(read.data?.next ?? null)}>
              {t('comms.more')}
            </Button>
          </div>
        )}
      </ReadStates>
      {missing.length > 0 && (
        <fieldset className="flex flex-col gap-1">
          <legend className="font-medium">{t('comms.audience.pickedElsewhere')}</legend>
          {(others.data ?? missing.map((id) => ({ id, label: id }))).map((i) => (
            <label key={i.id} className="flex items-center gap-2">
              <input type="checkbox" checked onChange={(e) => toggle(i.id, e.target.checked)} />
              <span className="break-words">{i.label}</span>
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}
