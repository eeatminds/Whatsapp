import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  post,
  put,
  useApi,
  errorMessage,
  LEAD_STAGES,
  type CallApp,
  type CallsSummary,
  type Contact,
  type ContactFilter,
  type LeadReport,
  type LeadStage,
  type Paged,
  type TeamMember,
} from '../api';
import { LeadCallCell } from '../components/calls';
import { useSession } from '../session';
import { isCaller, memberLabel, memberName, useTeam } from '../team';
import { Button, Callout, Card, Empty, ErrorNote, Loading, Modal, PageHeader, Pagination, Segmented, TagChip, useToast } from '../components/ui';
import { Funnel } from '../components/charts';
import { AddedAt, fieldLabel } from './ContactColumns';
import { OriginSelect, type Origin } from '../country';
import { IconDownload, IconSearch, IconTable } from '../components/icons';
import { displayName, formatDateTime, formatNumber, formatPhone, percent, relativeTime } from '../format';

type Preset = '7' | '30' | '90' | 'month' | 'all' | 'custom';

const PRESETS: Array<{ value: Preset; label: string }> = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: 'month', label: 'This month' },
  { value: 'all', label: 'All time' },
  { value: 'custom', label: 'Custom' },
];

function ymd(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function rangeFor(preset: Preset, custom: { from: string; to: string }): { from?: string; to?: string } {
  const today = new Date();
  if (preset === 'all') return {};
  if (preset === 'custom') return { from: custom.from || undefined, to: custom.to || undefined };
  if (preset === 'month') return { from: ymd(new Date(today.getFullYear(), today.getMonth(), 1)), to: ymd(today) };
  const start = new Date(today);
  start.setDate(start.getDate() - (Number(preset) - 1));
  return { from: ymd(start), to: ymd(today) };
}

function rangeLabel(range: { from?: string; to?: string }): string {
  const fmt = (v: string) => new Date(`${v}T12:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  if (!range.from && !range.to) return 'All time';
  if (range.from && range.to) return `${fmt(range.from)} to ${fmt(range.to)}`;
  return range.from ? `From ${fmt(range.from)}` : `Until ${fmt(range.to!)}`;
}

function query(params: { [key: string]: string | number | undefined | unknown[] }): string {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '' && !Array.isArray(v)) out.set(k, String(v));
  return out.toString();
}

const STAGE_LABEL = Object.fromEntries(LEAD_STAGES.map(s => [s.value, s.label])) as Record<LeadStage, string>;

export function StagePill({ stage }: { stage: LeadStage }) {
  return (
    <span className={`stage-pill stage-${stage}`}>
      <span className="dot" />
      {STAGE_LABEL[stage]}
    </span>
  );
}

export function StageSelect({ contact, onSaved }: { contact: Contact; onSaved: (c: Contact) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  return (
    <select
      className={`stage-select stage-${contact.leadStage}`}
      value={contact.leadStage}
      disabled={busy}
      aria-label={`Lead stage for ${displayName(contact)}`}
      onChange={async e => {
        setBusy(true);
        try {
          onSaved(await put<Contact>(`/api/contacts/${contact.id}/lead`, { stage: e.target.value }));
        } catch (err) {
          toast.error(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      {LEAD_STAGES.map(s => (
        <option key={s.value} value={s.value}>
          {s.label}
        </option>
      ))}
    </select>
  );
}

/** Who a lead is given to; changing it gives the lead to someone else (or to no one). */
function AssigneeSelect({ contact, team, onSaved }: { contact: Contact; team: TeamMember[]; onSaved: (c: Contact) => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const known = contact.assignedTo === null || team.some(m => m.id === contact.assignedTo);
  return (
    <select
      className={`assignee-select ${contact.assignedTo === null ? 'none' : ''}`}
      value={contact.assignedTo ?? ''}
      disabled={busy}
      aria-label={`Who ${displayName(contact)} is given to`}
      onChange={async e => {
        const userId = e.target.value ? Number(e.target.value) : null;
        setBusy(true);
        try {
          await post('/api/leads/assign', { ids: [contact.id], userId });
          onSaved({ ...contact, assignedTo: userId, assignedAt: userId ? new Date().toISOString() : null });
        } catch (err) {
          toast.error(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <option value="">Not given yet</option>
      {!known && <option value={contact.assignedTo!}>Someone no longer in the team</option>}
      {team.map(m => (
        <option key={m.id} value={m.id}>
          {memberLabel(m)}
        </option>
      ))}
    </select>
  );
}

/** A few of the lead's own details (pincode, city, requirement…) so a caller knows who they are calling. */
function LeadDetails({ contact, hide }: { contact: Contact; hide: string[] }) {
  const entries = Object.entries(contact.attributes)
    .filter(([key, value]) => key !== 'sheet_tab' && !hide.includes(key) && value.trim())
    .slice(0, 4);
  if (entries.length === 0) return null;
  return (
    <div className="small muted" style={{ marginTop: 2 }}>
      {entries.map(([key, value]) => `${key.replace(/_/g, ' ')}: ${value.length > 60 ? `${value.slice(0, 60)}…` : value}`).join(' · ')}
    </div>
  );
}

const MAX_LEAD_COLUMNS = 6;

/**
 * Which of the business's own fields (course, budget, city...) get a column on the Leads page.
 * The choice is the business's, so everyone sees the same columns, callers included.
 */
function LeadColumnsButton({ columns, onSaved }: { columns: string[]; onSaved: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string[]>(columns);
  const [busy, setBusy] = useState(false);
  const { data, error } = useApi<{ fields: Array<{ key: string; count: number; sample: string | null }> }>(open ? '/api/contacts/fields' : null);
  const fields = data?.fields ?? [];
  // A chosen field no contact has any more still shows, so it can be unticked.
  const keys = [...fields.map(f => f.key), ...chosen.filter(k => !fields.some(f => f.key === k))];
  const toggle = (key: string, on: boolean) => setChosen(prev => (on ? [...prev, key] : prev.filter(k => k !== key)));
  const save = async () => {
    setBusy(true);
    try {
      await put('/api/settings', { leadColumns: chosen });
      toast.success(chosen.length ? 'Columns saved. Everyone in your team sees them, callers too.' : 'Extra columns removed');
      setOpen(false);
      onSaved();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        size="sm"
        icon={<IconTable size={14} />}
        onClick={() => {
          setChosen(columns);
          setOpen(true);
        }}
      >
        Columns{columns.length ? ` (${columns.length})` : ''}
      </Button>
      {open && (
        <Modal
          title="Extra columns on the Leads page"
          onClose={() => setOpen(false)}
          footer={
            <>
              <Button onClick={() => setOpen(false)}>Cancel</Button>
              <Button variant="primary" loading={busy} onClick={() => void save()}>
                Save
              </Button>
            </>
          }
        >
          <div className="stack">
            <p className="secondary" style={{ margin: 0 }}>
              Show your own details as columns, like the course a lead asked about. Everyone in your team sees the same columns, callers too. Up to{' '}
              {MAX_LEAD_COLUMNS}.
            </p>
            <ErrorNote error={error} />
            {!data && !error ? (
              <Loading />
            ) : keys.length === 0 ? (
              <p className="muted" style={{ margin: 0 }}>
                Your leads have no extra details yet. They come from the columns of your Google Sheet, website form or imported list.
              </p>
            ) : (
              <div className="stack tight">
                {keys.map(key => {
                  const field = fields.find(f => f.key === key);
                  const on = chosen.includes(key);
                  return (
                    <label key={key} className={`option-card ${on ? 'selected' : ''}`} style={{ alignItems: 'center' }}>
                      <input type="checkbox" checked={on} disabled={!on && chosen.length >= MAX_LEAD_COLUMNS} onChange={e => toggle(key, e.target.checked)} />
                      <span className="stack tight" style={{ minWidth: 0 }}>
                        <strong>{fieldLabel(key)}</strong>
                        <span className="small muted">
                          {field ? `${formatNumber(field.count)} lead${field.count === 1 ? '' : 's'}` : 'No leads have it now'}
                          {field?.sample ? ` · e.g. ${field.sample}` : ''}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            <p className="hint" style={{ margin: 0 }}>
              To rename a detail (for example "course_interested" to "course"), use Contacts → Columns → Manage custom fields.
            </p>
          </div>
        </Modal>
      )}
    </>
  );
}

/** Call or WhatsApp a lead from the phone or computer the caller is on. */
function ContactLinks({ phone }: { phone: string }) {
  const digits = phone.replace(/\D/g, '');
  return (
    <span className="lead-contact">
      <a href={`tel:+${digits}`}>📞 Call</a>
      <a href={`https://wa.me/${digits}`} target="_blank" rel="noreferrer noopener">
        💬 WhatsApp
      </a>
    </span>
  );
}

export function RemarkCell({ contact, onSaved }: { contact: Contact; onSaved: (c: Contact) => void }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(contact.leadRemark ?? '');
  const [busy, setBusy] = useState(false);
  useEffect(() => setText(contact.leadRemark ?? ''), [contact.leadRemark]);

  const save = async () => {
    setBusy(true);
    try {
      onSaved(await put<Contact>(`/api/contacts/${contact.id}/lead`, { remark: text.trim() }));
      setEditing(false);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <div className="stack tight remark-edit">
        <textarea
          className="textarea"
          rows={3}
          autoFocus
          maxLength={2000}
          value={text}
          placeholder="What was discussed on the call, next step…"
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save();
            if (e.key === 'Escape') setEditing(false);
          }}
        />
        <div className="row">
          <Button size="sm" variant="primary" loading={busy} onClick={() => void save()}>
            Save
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  return (
    <button type="button" className="remark-view" onClick={() => setEditing(true)} title="Click to edit the remark">
      {contact.leadRemark ? (
        <>
          <span className="remark-text">{contact.leadRemark}</span>
          <span className="small muted">
            {contact.leadRemarkBy}
            {contact.leadRemarkAt ? ` · ${relativeTime(contact.leadRemarkAt)}` : ''}
          </span>
        </>
      ) : (
        <span className="small muted">+ Add remark</span>
      )}
    </button>
  );
}

function ScoreBoard({ report, onStage, active }: { report: LeadReport; onStage: (s: LeadStage | undefined) => void; active?: LeadStage }) {
  const total = report.total;
  return (
    <Card title="Score board" subtitle="Leads added in this period, by where they are now.">
      <div className="scoreboard">
        <div>
          <div className="stat-label">Total leads</div>
          <div className="hero-number">{formatNumber(total)}</div>
        </div>
        <div className="stack" style={{ gap: 10, flex: 1, minWidth: 0 }}>
          <div className="stage-bar" role="img" aria-label={LEAD_STAGES.map(s => `${s.label} ${report.byStage[s.value]}`).join(', ')}>
            {total > 0 &&
              LEAD_STAGES.filter(s => report.byStage[s.value] > 0).map(s => (
                <span
                  key={s.value}
                  className={`stage-seg stage-${s.value}`}
                  style={{ flexGrow: report.byStage[s.value] }}
                  title={`${s.label}: ${formatNumber(report.byStage[s.value])} (${percent(report.byStage[s.value], total)})`}
                />
              ))}
          </div>
          <div className="stage-legend">
            {LEAD_STAGES.map(s => (
              <button
                key={s.value}
                type="button"
                className={`stage-legend-item ${active === s.value ? 'active' : ''}`}
                onClick={() => onStage(active === s.value ? undefined : s.value)}
                title={`Show ${s.label.toLowerCase()} leads below`}
              >
                <span className={`swatch stage-${s.value}`} />
                <span className="secondary">{s.label}</span>
                <strong>{formatNumber(report.byStage[s.value])}</strong>
                <span className="small muted">{percent(report.byStage[s.value], total)}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </Card>
  );
}

function downloadChannels(report: LeadReport) {
  const esc = (v: string | number) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const rows = [
    ['Channel', 'Leads', 'Untouched', 'Warm', 'Cold', 'Closed'],
    ...report.channels.map(c => [c.name, c.leads, c.untouched, c.warm, c.cold, c.closed]),
  ];
  const blob = new Blob(['﻿' + rows.map(r => r.map(esc).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'lead-channels.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Channels({ report, onChannel, active }: { report: LeadReport; onChannel: (key: string | undefined) => void; active?: string }) {
  return (
    <Card
      title="Top performing channels"
      subtitle="Where leads came from. Click a row to see its leads."
      bodyClass=""
      actions={
        report.channels.length > 0 && (
          <Button size="sm" variant="ghost" icon={<IconDownload size={15} />} onClick={() => downloadChannels(report)}>
            CSV
          </Button>
        )
      }
    >
      {report.channels.length === 0 ? (
        <p className="muted" style={{ padding: '16px 20px' }}>
          No leads in this period.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Channel</th>
                <th className="num">Leads</th>
                <th className="num">Warm</th>
                <th className="num">Closed</th>
                <th className="num">Closed rate</th>
              </tr>
            </thead>
            <tbody>
              {report.channels.map(c => (
                <tr key={c.key} className={`clickable ${active === c.key ? 'selected' : ''}`} onClick={() => onChannel(active === c.key ? undefined : c.key)}>
                  <td>{c.name}</td>
                  <td className="num nowrap">
                    {formatNumber(c.leads)} <span className="small muted">({percent(c.leads, report.total, 1)})</span>
                  </td>
                  <td className="num">{formatNumber(c.warm)}</td>
                  <td className="num">{formatNumber(c.closed)}</td>
                  <td className="num">{percent(c.closed, c.leads, 1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

export function LeadsPage() {
  const { me } = useSession();
  const caller = isCaller(me);
  const { team, byId } = useTeam(!caller);
  const toast = useToast();
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [params, setParams] = useSearchParams();
  const [preset, setPreset] = useState<Preset>((params.get('range') as Preset) || '30');
  const [custom, setCustom] = useState({ from: params.get('from') ?? '', to: params.get('to') ?? '' });
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const stage = (params.get('stage') as LeadStage | null) ?? undefined;
  const channel = params.get('channel') ?? undefined;
  const origin = (params.get('origin') as Origin | null) ?? undefined;
  const assignee = caller ? undefined : (params.get('assignee') ?? undefined);
  const range = useMemo(() => rangeFor(preset, custom), [preset, custom]);

  const setFilter = (next: { stage?: LeadStage; channel?: string; origin?: Origin; assignee?: string }) => {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) {
      if (v) p.set(k, v);
      else p.delete(k);
    }
    setParams(p, { replace: true });
    setPage(1);
    setSelected(new Set());
  };

  useEffect(() => {
    const t = setTimeout(() => {
      setQ(search.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const reportPath = `/api/leads/report?${query({ ...range, assignee })}`;
  const { data: report, error: reportError, loading: reportLoading, reload: reloadReport } = useApi<LeadReport>(reportPath);
  const filter = { ...range, stage, channel, origin, assignee, q: q || undefined } satisfies ContactFilter;
  const listPath = `/api/contacts?${query({ ...filter, page, pageSize: 25 })}`;
  const { data: list, error: listError, setData, reload: reloadList } = useApi<Paged<Contact>>(listPath);
  // Calls made from team phones (the WA Reach Calls app), once the business has connected one.
  const shownIds = list?.items.map(c => c.id).join(',') ?? '';
  const { data: calls } = useApi<CallsSummary>(shownIds ? `/api/calls/summary?ids=${shownIds}` : null, { poll: 60_000 });
  const tracking = !!calls?.tracking;
  const { data: callApp } = useApi<CallApp>(caller ? '/api/call-app' : null);
  const pageIds = list?.items.map(c => c.id) ?? [];
  const allOnPage = pageIds.length > 0 && pageIds.every(id => selected.has(id));
  const toggle = (id: number, on: boolean) =>
    setSelected(prev => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const giveSelected = async (userId: number | null) => {
    try {
      const { affected } = await post<{ affected: number }>('/api/leads/assign', { ids: [...selected], userId });
      const who = userId === null ? 'no one' : byId.get(userId) ? memberName(byId.get(userId)!) : 'them';
      toast.success(`${affected} lead${affected === 1 ? '' : 's'} given to ${who}`);
      setSelected(new Set());
      await Promise.all([reloadList(), reloadReport()]);
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  // Update the row in place (it stays visible even if it no longer matches the stage filter
  // until the next reload), and refresh the numbers above.
  const onSaved = (c: Contact) => {
    setData(prev => prev && { ...prev, items: prev.items.map(i => (i.id === c.id ? c : i)) });
    void reloadReport();
  };

  if (reportLoading && !report) return <Loading />;
  const extraColumns = report?.columns ?? [];
  const channelName = channel ? (report?.channels.find(c => c.key === channel)?.name ?? 'this channel') : null;

  return (
    <div className="page">
      <PageHeader
        title={caller ? 'Your leads' : 'Leads'}
        description={
          caller
            ? me.user?.leadScope === 'all'
              ? 'Every lead: call them, then set the stage and note what was said.'
              : me.user?.leadScope === 'tag'
                ? 'Your leads: call them, then set the stage and note what was said.'
                : 'The leads given to you: call them, then set the stage and note what was said.'
            : 'Every lead in one place: where it came from, who it is given to, its stage, and what was said on the call.'
        }
        actions={
          caller ? undefined : (
            <a className="btn" href={`/api/contacts/export.csv?${query(filter)}`}>
              <IconDownload size={16} /> Export
            </a>
          )
        }
      />
      {caller && callApp?.url && callApp.myPhones === 0 && (
        <Callout>
          <div className="row wrap between" style={{ gap: 10, flex: 1 }}>
            <span>Install WA Reach Calls on your work phone, so the calls you make show next to your leads.</span>
            <a className="btn sm" href={callApp.url} download>
              <IconDownload size={14} /> Get the app
            </a>
          </div>
        </Callout>
      )}
      <div className="row wrap lead-range">
        <Segmented value={preset} onChange={setPreset} options={PRESETS} />
        {preset === 'custom' && (
          <div className="row">
            <input className="input sm" type="date" value={custom.from} max={custom.to || undefined} onChange={e => setCustom({ ...custom, from: e.target.value })} aria-label="From" />
            <span className="muted">to</span>
            <input className="input sm" type="date" value={custom.to} min={custom.from || undefined} onChange={e => setCustom({ ...custom, to: e.target.value })} aria-label="To" />
          </div>
        )}
        <span className="small muted">Date range: {rangeLabel(range)}</span>
      </div>
      <ErrorNote error={reportError} />
      {report && (
        <>
          <ScoreBoard report={report} active={stage} onStage={s => setFilter({ stage: s })} />
          {/* Callers get straight to their list; the channel and funnel charts are for the admin. */}
          {!caller && <div className="grid cols-2">
            <Channels report={report} active={channel} onChannel={key => setFilter({ channel: key })} />
            <Card title="Lead funnel" subtitle="How far leads from this period have got.">
              <Funnel stages={report.funnel.map(f => ({ label: f.label, value: f.count }))} caption="Share of all leads" baseLabel="Of total" />
            </Card>
          </div>}
        </>
      )}

      <Card bodyClass="">
        <div className="card-header leads-filters">
          <div className="row wrap" style={{ gap: 10, flex: 1 }}>
            <div className="row" style={{ position: 'relative', minWidth: 200, flex: '1 1 200px', maxWidth: 300 }}>
              <IconSearch size={16} style={{ position: 'absolute', left: 10, color: 'var(--text-muted)' }} />
              <input className="input sm" style={{ paddingLeft: 32 }} value={search} onChange={e => setSearch(e.target.value)} placeholder="Search name, phone or email" aria-label="Search leads" />
            </div>
            <Segmented
              value={stage ?? 'all'}
              onChange={v => setFilter({ stage: v === 'all' ? undefined : (v as LeadStage) })}
              options={[{ value: 'all', label: 'All' }, ...LEAD_STAGES.map(s => ({ value: s.value, label: s.label }))]}
            />
            <select className="select sm" style={{ width: 'auto' }} value={channel ?? ''} onChange={e => setFilter({ channel: e.target.value || undefined })} aria-label="Channel">
              <option value="">All channels</option>
              {report?.channels.map(c => (
                <option key={c.key} value={c.key}>
                  {c.name}
                </option>
              ))}
            </select>
            {report && <OriginSelect value={origin} home={report.homeCountry} onChange={value => setFilter({ origin: value })} />}
            {!caller && team.length > 0 && (
              <select className="select sm" style={{ width: 'auto' }} value={assignee ?? ''} onChange={e => setFilter({ assignee: e.target.value || undefined })} aria-label="Given to">
                <option value="">Given to anyone</option>
                <option value="none">Not given yet</option>
                {team.map(m => (
                  <option key={m.id} value={m.id}>
                    Given to {memberName(m)}
                  </option>
                ))}
              </select>
            )}
          </div>
          {!caller && <LeadColumnsButton columns={extraColumns} onSaved={() => void reloadReport()} />}
          <span className="small muted nowrap">
            {list ? `${formatNumber(list.total)} lead${list.total === 1 ? '' : 's'}` : ''}
            {channelName ? ` from ${channelName}` : ''}
          </span>
        </div>
        <ErrorNote error={listError} />
        {!caller && selected.size > 0 && (
          <div className="lead-bulk" role="region" aria-label="Selected leads">
            <strong>
              {selected.size} selected
            </strong>
            <select
              className="select sm"
              style={{ width: 'auto' }}
              value=""
              aria-label="Give the selected leads to"
              onChange={e => {
                if (e.target.value) void giveSelected(e.target.value === 'none' ? null : Number(e.target.value));
              }}
            >
              <option value="">Give to…</option>
              {team.map(m => (
                <option key={m.id} value={m.id}>
                  {memberLabel(m)}
                </option>
              ))}
              <option value="none">No one (take back)</option>
            </select>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              Clear
            </Button>
          </div>
        )}
        {list && list.items.length === 0 ? (
          <Empty title={caller ? (report?.total ? 'No leads match these filters' : 'No leads given to you yet') : report?.total ? 'No leads match these filters' : 'No leads yet'}>
            {report?.total ? (
              'Try another stage, channel or date range.'
            ) : caller ? (
              'Your admin gives leads out from the Leads page. They show up here as soon as they do.'
            ) : (
              <>
                Leads appear here as they come in. <Link to="/automations?tab=leads">Connect a Google Sheet or website form</Link>, or{' '}
                <Link to="/contacts">import a list</Link>.
              </>
            )}
          </Empty>
        ) : (
          list && (
            <>
              <div className="table-wrap">
                <table className="table leads-table">
                  <thead>
                    <tr>
                      {!caller && (
                        <th style={{ width: 32 }}>
                          <input
                            type="checkbox"
                            aria-label="Select all leads on this page"
                            checked={allOnPage}
                            onChange={e => setSelected(prev => {
                              const next = new Set(prev);
                              for (const id of pageIds) {
                                if (e.target.checked) next.add(id);
                                else next.delete(id);
                              }
                              return next;
                            })}
                          />
                        </th>
                      )}
                      <th>Lead</th>
                      {extraColumns.map(key => (
                        <th key={key}>{fieldLabel(key)}</th>
                      ))}
                      <th>Channel</th>
                      {!caller && team.length > 0 && <th>Given to</th>}
                      {tracking && <th>Calls</th>}
                      <th>Lead stage</th>
                      <th>Lead remark</th>
                      <th>Added to WA Reach</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map(c => (
                      <tr key={c.id} className={selected.has(c.id) ? 'selected' : undefined}>
                        {!caller && (
                          <td>
                            <input type="checkbox" aria-label={`Select ${displayName(c)}`} checked={selected.has(c.id)} onChange={e => toggle(c.id, e.target.checked)} />
                          </td>
                        )}
                        <td>
                          {caller ? (
                            <span className="strong">{displayName(c)}</span>
                          ) : (
                            <Link to={`/inbox/${c.id}`} className="strong">
                              {displayName(c)}
                            </Link>
                          )}
                          <div className="small muted mono">{formatPhone(c.phone)}</div>
                          {caller && <LeadDetails contact={c} hide={extraColumns} />}
                          {caller && <ContactLinks phone={c.phone} />}
                          {c.tags.length > 0 && (
                            <div className="row wrap" style={{ gap: 4, marginTop: 4 }}>
                              {c.tags.slice(0, 3).map(t => (
                                <TagChip key={t.id} tag={t} />
                              ))}
                            </div>
                          )}
                        </td>
                        {extraColumns.map(key => {
                          const value = c.attributes[key]?.trim();
                          return (
                            <td key={key} className="small lead-extra" title={value && value.length > 80 ? value : undefined}>
                              {value ? (value.length > 80 ? `${value.slice(0, 80)}…` : value) : <span className="muted">—</span>}
                            </td>
                          );
                        })}
                        <td className="secondary small">{c.channel}</td>
                        {!caller && team.length > 0 && (
                          <td>
                            <AssigneeSelect contact={c} team={team} onSaved={onSaved} />
                          </td>
                        )}
                        {tracking && (
                          <td>
                            <LeadCallCell calls={calls?.leads[c.id]} byId={caller ? undefined : byId} />
                          </td>
                        )}
                        <td>
                          <StageSelect contact={c} onSaved={onSaved} />
                        </td>
                        <td className="remark-col">
                          <RemarkCell contact={c} onSaved={onSaved} />
                        </td>
                        <td className="secondary small nowrap">
                          <AddedAt iso={c.createdAt} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination page={list.page} pageSize={list.pageSize} total={list.total} onPage={setPage} />
            </>
          )
        )}
      </Card>
    </div>
  );
}
