import { useState } from 'react';
import { Link } from 'react-router-dom';
import { del, errorMessage, post, put, useApi, type CallMapping, type CallService, type CallServiceEvent, type CallServiceStaff, type TeamMember } from '../api';
import { Badge, Button, Card, ErrorNote, Field, Loading, Modal, useConfirm, useToast } from './ui';
import { CopyField } from './official';
import { DIRECTION_LABEL } from './calls';
import { formatCallLength, formatDateTime, formatPhone, relativeTime } from '../format';
import { memberLabel } from '../team';

/**
 * Calls from a calling service (a virtual number such as Superfone): the phone's call log doesn't
 * show those calls, so the service sends them to a private link instead. The admin connects the
 * service here, once, and says which of its staff is which team member.
 */

interface ProviderChoice {
  key: string;
  label: string;
  provider: 'superfone' | 'generic';
  note: string;
}

const PROVIDERS: ProviderChoice[] = [
  { key: 'superfone', label: 'Superfone', provider: 'superfone', note: 'Step-by-step guide' },
  { key: 'exotel', label: 'Exotel', provider: 'generic', note: 'Set up from a test call' },
  { key: 'myoperator', label: 'MyOperator', provider: 'generic', note: 'Set up from a test call' },
  { key: 'knowlarity', label: 'Knowlarity', provider: 'generic', note: 'Set up from a test call' },
  { key: 'smartflo', label: 'Tata Smartflo', provider: 'generic', note: 'Set up from a test call' },
  { key: 'acefone', label: 'Acefone', provider: 'generic', note: 'Set up from a test call' },
  { key: 'ozonetel', label: 'Ozonetel', provider: 'generic', note: 'Set up from a test call' },
  { key: 'other', label: 'Other service', provider: 'generic', note: 'Any service that can send a webhook after each call' },
];

const STATUS_LABEL: Record<CallServiceEvent['status'], { text: string; tone?: 'green' | 'blue' | 'amber' | 'red' }> = {
  saved: { text: 'Call kept', tone: 'green' },
  updated: { text: 'Call completed', tone: 'green' },
  duplicate: { text: 'Sent again (already kept)' },
  not_lead: { text: 'Not a lead: nothing kept' },
  waiting_staff: { text: 'Waiting for "who is who"', tone: 'amber' },
  ignored: { text: 'Ignored' },
  unreadable: { text: "Couldn't read it", tone: 'red' },
  sample: { text: 'Test delivery', tone: 'blue' },
  download: { text: 'Recording: downloading', tone: 'blue' },
  failed: { text: 'Recording not saved', tone: 'red' },
  done: { text: 'Recording: nothing to do' },
};

/** What became of a delivery, in words. A "Recording available" notification reads as such. */
function eventLabel(e: CallServiceEvent): { text: string; tone?: 'green' | 'blue' | 'amber' | 'red' } {
  if (e.kind === 'download' && e.status === 'saved') return { text: 'Recording saved', tone: 'green' };
  if (e.kind === 'recording') {
    if (e.status === 'saved') return { text: 'Call kept (its recording came first)', tone: 'green' };
    if (e.status === 'duplicate' || e.status === 'updated') return { text: 'Recording link received', tone: 'blue' };
  }
  return STATUS_LABEL[e.status];
}

function staffLabel(st: CallServiceStaff): string {
  if (st.key === '') return 'Nobody (calls no one picked up)';
  return st.name || (st.phone ? (/^\d{8,15}$/.test(st.phone) ? formatPhone(st.phone) : st.phone) : 'Unnamed staff');
}

function ServiceStatus({ service }: { service: CallService }) {
  if (service.provider === 'generic' && !service.mapping) {
    return service.sample ? (
      <span className="small warn-text">⚠️ Test call received: open Settings and choose which field is which.</span>
    ) : (
      <span className="small muted">⏳ Waiting for a test call. Finish the steps in Settings.</span>
    );
  }
  if (service.lastCallAt) {
    return (
      <span className="small success-text">
        ✅ Receiving calls · last call with a lead {relativeTime(service.lastCallAt)} · {service.calls7d} in 7 days
      </span>
    );
  }
  if (service.lastEventAt) {
    return <span className="small success-text">✅ Connected · last delivery {relativeTime(service.lastEventAt)}. No calls with leads yet.</span>;
  }
  return <span className="small muted">⏳ Nothing received yet. Finish the steps in Settings.</span>;
}

export interface CallServicesList {
  items: CallService[];
  available: boolean;
}

/** The admin's calling services (polled), for the Calls page. */
export function useCallServices(enabled: boolean) {
  return useApi<CallServicesList>(enabled ? '/api/call-services' : null, { poll: 30_000 });
}

/** On the Calls page, for the admin: the connected calling services and what they've sent. */
export function CallServicesCard({
  team,
  data,
  error,
  reload,
  onChanged,
}: {
  team: TeamMember[];
  data: CallServicesList | undefined;
  error: string | null;
  reload: () => Promise<void> | void;
  onChanged: () => void;
}) {
  const [connecting, setConnecting] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const [logId, setLogId] = useState<number | null>(null);
  const items = data?.items ?? [];
  const open = items.find(s => s.id === openId);
  const logOf = items.find(s => s.id === logId);
  const changed = () => {
    void reload();
    onChanged();
  };

  return (
    <Card
      title="Calls from a calling service"
      subtitle="For teams who call through a virtual number (Superfone, Exotel, …). The phone doesn't see those calls, so the service sends them here. The phone app keeps working as it is."
      actions={
        items.length > 0 && data?.available ? (
          <Button size="sm" onClick={() => setConnecting(true)}>
            Connect another
          </Button>
        ) : undefined
      }
    >
      <ErrorNote error={error} />
      {!data ? (
        error ? null : <Loading />
      ) : !data.available ? (
        <p className="muted" style={{ margin: 0 }}>
          This needs the server's public web address (PUBLIC_URL in the server settings), so the calling service can reach it.
        </p>
      ) : items.length === 0 ? (
        <div className="row wrap" style={{ gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
          <p className="muted" style={{ margin: 0, flex: '1 1 320px' }}>
            Using a virtual number? Connect the calling service and its calls with leads come here too: who called, talk time, missed calls and recordings.
          </p>
          <Button variant="primary" onClick={() => setConnecting(true)}>
            Connect a calling service
          </Button>
        </div>
      ) : (
        <div className="stack">
          {items.map(s => (
            <div key={s.id} className="team-row">
              <div className="stack tight" style={{ flex: '1 1 300px' }}>
                <span className="row" style={{ gap: 8 }}>
                  <strong>{s.name}</strong>
                  {!s.active && <Badge tone="amber">Switched off</Badge>}
                </span>
                <ServiceStatus service={s} />
                {s.waiting > 0 && (
                  <span className="small warn-text">
                    ⚠️ {s.waiting} call{s.waiting === 1 ? '' : 's'} waiting: open Settings and say who is who.
                  </span>
                )}
              </div>
              <div className="row" style={{ gap: 6 }}>
                <Button size="sm" onClick={() => setOpenId(s.id)}>
                  Settings
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setLogId(s.id)}>
                  Delivery log
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
      {connecting && (
        <ConnectModal
          onClose={() => setConnecting(false)}
          onCreated={service => {
            setConnecting(false);
            void reload();
            setOpenId(service.id);
          }}
        />
      )}
      {open && <ServiceModal service={open} team={team} onClose={() => setOpenId(null)} onChanged={changed} />}
      {logOf && <EventsModal service={logOf} onClose={() => setLogId(null)} />}
    </Card>
  );
}

function ConnectModal({ onClose, onCreated }: { onClose: () => void; onCreated: (service: CallService) => void }) {
  const toast = useToast();
  const [choice, setChoice] = useState<ProviderChoice>(PROVIDERS[0]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const label = choice.key === 'other' ? name.trim() || 'Calling service' : choice.label;
      const { service } = await post<{ service: CallService }>('/api/call-services', { provider: choice.provider, name: label });
      onCreated(service);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Connect a calling service"
      wide
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={choice.key === 'other' && !name.trim()} onClick={() => void create()}>
            Next
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="secondary" style={{ margin: 0 }}>
          Which service does your team call through? Only calls with your leads are kept; every other call is ignored.
        </p>
        <div className="provider-grid">
          {PROVIDERS.map(p => (
            <label key={p.key} className={`option-card ${choice.key === p.key ? 'selected' : ''}`}>
              <input type="radio" name="provider" checked={choice.key === p.key} onChange={() => setChoice(p)} />
              <span className="stack tight">
                <strong>{p.label}</strong>
                <span className="small muted">{p.note}</span>
              </span>
            </label>
          ))}
        </div>
        {choice.key === 'other' && (
          <Field label="Its name" hint="Shown next to its calls, for example the service's brand name.">
            <input className="input" value={name} maxLength={60} onChange={e => setName(e.target.value)} placeholder="e.g. Servetel" style={{ maxWidth: 320 }} />
          </Field>
        )}
        {choice.provider === 'generic' && choice.key !== 'other' && (
          <p className="hint" style={{ margin: 0 }}>
            {choice.label} can send a webhook after each call. You'll paste a link into its settings, make one test call, and tell WA Reach which detail is
            which (it guesses most of them).
          </p>
        )}
      </div>
    </Modal>
  );
}

function LiveStatus({ service }: { service: CallService }) {
  if (!service.active) {
    return (
      <div className="callout warn">
        <div>
          <strong>Switched off.</strong> Calls the service sends now are refused. Switch it on below.
        </div>
      </div>
    );
  }
  if (service.lastCallAt) {
    return (
      <div className="callout success">
        <div>
          <strong>Receiving calls.</strong> Last call with a lead {relativeTime(service.lastCallAt)}.
        </div>
      </div>
    );
  }
  if (service.lastEventAt) {
    return (
      <div className="callout success">
        <div>
          <strong>Connected.</strong> Last delivery {relativeTime(service.lastEventAt)}. Calls with numbers that aren't leads are not kept, so a test call to your
          own number shows only in the Delivery log.
        </div>
      </div>
    );
  }
  return (
    <div className="callout">
      <div>
        <strong>Waiting for the first delivery…</strong> This updates by itself.
      </div>
    </div>
  );
}

function SuperfoneSteps({ service }: { service: CallService }) {
  return (
    <div className="grid cols-2">
      <div className="stack">
        <ol className="setup-steps">
          <li>
            Open <strong>admin.superfone.co.in</strong> on a computer and sign in as the Superfone admin. Go to <strong>Automations</strong>.
          </li>
          <li>
            Create an automation for the event <strong>All calls</strong> (ALL_CALLS) with a <strong>Webhook</strong> action.
          </li>
          <li>
            Paste the <strong>Link</strong> as its URL (method POST). Add a header: the <strong>Header name</strong> and <strong>Header value</strong> shown here.
            Save.
          </li>
          <li>
            Create a second automation the same way for <strong>Recording available</strong> (CDR_RECORDING_AVAILABLE), with the same link and header.
          </li>
          <li>Make one test call to a lead from the Superfone app. It shows on this page within a minute.</li>
        </ol>
        <p className="hint" style={{ margin: 0 }}>
          Superfone's recording links stop working after about 7 days, so WA Reach saves a copy straight away and deletes it after your Recordings setting (7 to
          30 days). Keep the header value secret, like a password: anyone with it and the link could send calls here.
        </p>
      </div>
      <div className="stack">
        {service.url && <CopyField label="Link (URL)" value={service.url} />}
        <CopyField label="Header name" value={service.header.name} />
        <CopyField label="Header value" value={service.header.value} />
        <LiveStatus service={service} />
      </div>
    </div>
  );
}

function GenericSteps({ service, onChanged }: { service: CallService; onChanged: () => void }) {
  const toast = useToast();
  return (
    <div className="grid cols-2">
      <div className="stack">
        <ol className="setup-steps">
          <li>
            In {service.name}'s settings, find <strong>Webhooks</strong>, <strong>Integrations</strong> or <strong>API</strong>, and add a webhook sent{' '}
            <strong>after each call</strong> (sometimes called "call end", "CDR" or "passthru").
          </li>
          <li>Paste the Link as its URL. If it lets you add a header, add the Header name and value too.</li>
          <li>Make one short test call to a lead. What the service sent shows below.</li>
          <li>Tell WA Reach which detail is which (it guesses most of them), and save.</li>
        </ol>
        <label className="row small" style={{ gap: 8 }}>
          <input
            type="checkbox"
            checked={!service.requireHeader}
            onChange={async e => {
              try {
                await put(`/api/call-services/${service.id}`, { requireHeader: !e.target.checked });
                onChanged();
              } catch (err) {
                toast.error(errorMessage(err));
              }
            }}
          />
          <span>
            {service.name} can't add a header: accept deliveries with the link alone. <span className="muted">(Less safe: keep the link private.)</span>
          </span>
        </label>
      </div>
      <div className="stack">
        {service.url && <CopyField label="Link (URL)" value={service.url} />}
        <CopyField label="Header name" value={service.header.name} />
        <CopyField label="Header value" value={service.header.value} />
        <LiveStatus service={service} />
      </div>
    </div>
  );
}

type MappingDraft = {
  customer: string;
  staff: string;
  staffName: string;
  startedAt: string;
  duration: string;
  directionPath: string;
  incoming: string;
  answeredPath: string;
  answeredValues: string;
  recording: string;
  callId: string;
};

function draftOf(mapping: Partial<CallMapping> | null | undefined): MappingDraft {
  return {
    customer: mapping?.customer ?? '',
    staff: mapping?.staff ?? '',
    staffName: mapping?.staffName ?? '',
    startedAt: mapping?.startedAt ?? '',
    duration: mapping?.duration ?? '',
    directionPath: mapping?.direction?.path ?? '',
    incoming: mapping?.direction?.incoming ?? 'inbound, incoming',
    answeredPath: mapping?.answered?.path ?? '',
    answeredValues: mapping?.answered?.values ?? 'answered, completed',
    recording: mapping?.recording ?? '',
    callId: mapping?.callId ?? '',
  };
}

/** "Other service": which detail of its delivery is the customer's number, the talk time, and so on. */
function FieldChoices({ service, onChanged }: { service: CallService; onChanged: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<MappingDraft>(() => draftOf(service.mapping ?? service.guess));
  const [busy, setBusy] = useState(false);
  const sample = service.sample ?? [];
  const valueOf = (path: string) => sample.find(f => f.path === path)?.value;
  const known = [...new Set([...sample.map(f => f.path), ...Object.values(draftOf(service.mapping)).filter(v => v && !v.includes(','))])].filter(Boolean);
  const set = (key: keyof MappingDraft) => (value: string) => setDraft(d => ({ ...d, [key]: value }));

  if (!service.mapping && !service.sample) {
    return (
      <p className="muted" style={{ margin: 0 }}>
        Waiting for a test call. Once {service.name} sends one, its details show here to choose from.
      </p>
    );
  }

  const select = (key: keyof MappingDraft, label: string, hint?: string, required?: boolean) => (
    <tr key={key}>
      <td>
        <strong>{label}</strong>
        {hint && <div className="small muted">{hint}</div>}
      </td>
      <td>
        <select className="select" value={draft[key]} onChange={e => set(key)(e.target.value)} aria-label={label}>
          <option value="">{required ? 'Choose…' : 'Not sent'}</option>
          {known.map(path => (
            <option key={path} value={path}>
              {path}
            </option>
          ))}
        </select>
      </td>
      <td className="small secondary mono">{draft[key] ? (valueOf(draft[key]) ?? '') : ''}</td>
    </tr>
  );

  const save = async () => {
    setBusy(true);
    try {
      const mapping: CallMapping = {
        customer: draft.customer,
        staff: draft.staff || null,
        staffName: draft.staffName || null,
        startedAt: draft.startedAt || null,
        duration: draft.duration || null,
        direction: draft.directionPath ? { path: draft.directionPath, incoming: draft.incoming || 'inbound' } : null,
        answered: draft.answeredPath ? { path: draft.answeredPath, values: draft.answeredValues || 'answered' } : null,
        recording: draft.recording || null,
        callId: draft.callId || null,
      };
      await put(`/api/call-services/${service.id}`, { mapping });
      toast.success('Saved. Calls with leads are kept from now on.');
      onChanged();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack">
      {service.sample ? (
        <div className="callout success">
          <div>
            <strong>Delivery received.</strong> Check each detail below (WA Reach has guessed), then save. Once saved, this sample is deleted.
          </div>
        </div>
      ) : (
        <p className="small muted" style={{ margin: 0 }}>
          To change these, make another test call: when a delivery can't be read, it shows here again.
        </p>
      )}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>WA Reach needs</th>
              <th>Comes from</th>
              <th>In the test call</th>
            </tr>
          </thead>
          <tbody>
            {select('customer', "Customer's number", undefined, true)}
            {select('staff', "Staff member's number, id or email", 'Used to tell who made or took the call')}
            {select('staffName', "Staff member's name")}
            {select('startedAt', 'When the call started', 'A time with no zone is read as your business time')}
            {select('duration', 'Talk time', 'Seconds, or 00:03:25')}
            {select('callId', 'Call id', 'Stops a call sent twice being kept twice')}
            {select('recording', 'Recording link')}
            <tr>
              <td>
                <strong>Came in or went out</strong>
                <div className="small muted">Calls with one of these values came in; the rest went out</div>
              </td>
              <td>
                <select className="select" value={draft.directionPath} onChange={e => set('directionPath')(e.target.value)} aria-label="Direction field">
                  <option value="">Not sent (all went out)</option>
                  {known.map(path => (
                    <option key={path} value={path}>
                      {path}
                    </option>
                  ))}
                </select>
                {draft.directionPath && (
                  <input className="input sm" style={{ marginTop: 6 }} value={draft.incoming} onChange={e => set('incoming')(e.target.value)} aria-label="Values for incoming" />
                )}
              </td>
              <td className="small secondary mono">{draft.directionPath ? (valueOf(draft.directionPath) ?? '') : ''}</td>
            </tr>
            <tr>
              <td>
                <strong>Answered when it says</strong>
                <div className="small muted">Without it: answered when the talk time is more than 0</div>
              </td>
              <td>
                <select className="select" value={draft.answeredPath} onChange={e => set('answeredPath')(e.target.value)} aria-label="Answered field">
                  <option value="">Use the talk time</option>
                  {known.map(path => (
                    <option key={path} value={path}>
                      {path}
                    </option>
                  ))}
                </select>
                {draft.answeredPath && (
                  <input
                    className="input sm"
                    style={{ marginTop: 6 }}
                    value={draft.answeredValues}
                    onChange={e => set('answeredValues')(e.target.value)}
                    aria-label="Values for answered"
                  />
                )}
              </td>
              <td className="small secondary mono">{draft.answeredPath ? (valueOf(draft.answeredPath) ?? '') : ''}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div>
        <Button variant="primary" loading={busy} disabled={!draft.customer} onClick={() => void save()}>
          Save fields
        </Button>
      </div>
    </div>
  );
}

/** Which team member each of the service's staff is. Calls wait (up to 30 days) until this is set. */
function WhoIsWho({ service, team, onChanged }: { service: CallService; team: TeamMember[]; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<number | null>(null);
  const choose = async (st: CallServiceStaff, value: string) => {
    setBusy(st.id);
    try {
      const body = value === 'ignore' ? { ignored: true } : { userId: value ? Number(value) : null };
      const result = await put<{ stored: number; moved: number }>(`/api/call-services/${service.id}/staff/${st.id}`, body);
      const parts = [result.stored ? `${result.stored} waiting call${result.stored === 1 ? '' : 's'} kept` : '', result.moved ? `${result.moved} moved` : ''].filter(Boolean);
      toast.success(parts.length ? `Saved: ${parts.join(', ')}` : 'Saved');
      onChanged();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };
  // Calls no one picked up go to the lead's person; that row only needs a choice once some wait.
  const staff = service.staff.filter(st => st.key !== '' || st.waiting > 0 || st.userId !== null || st.ignored);
  return (
    <div className="stack tight">
      <strong>Who is who</strong>
      <span className="small secondary">
        {service.name} says which of its staff made or took each call. Pick the WA Reach person for each, once. A person whose name matches exactly is picked for
        you.
      </span>
      {staff.length === 0 ? (
        <p className="small muted" style={{ margin: '6px 0 0' }}>
          Staff show here after their first call with a lead.
        </p>
      ) : (
        <div className="table-wrap" style={{ marginTop: 6 }}>
          <table className="table">
            <thead>
              <tr>
                <th>{service.name} staff</th>
                <th className="num">Calls seen</th>
                <th>WA Reach person</th>
              </tr>
            </thead>
            <tbody>
              {staff.map(st => (
                <tr key={st.id}>
                  <td>
                    <strong>{staffLabel(st)}</strong>
                    {st.name && st.phone && <div className="small secondary">{/^\d{8,15}$/.test(st.phone) ? formatPhone(st.phone) : st.phone}</div>}
                    {st.key === '' && <div className="small muted">Missed calls go to the lead's person when the lead is given to someone; the rest come here.</div>}
                  </td>
                  <td className="num">{st.calls}</td>
                  <td>
                    <select
                      className="select"
                      style={{ maxWidth: 260 }}
                      value={st.ignored ? 'ignore' : st.userId && !st.leftTeam ? String(st.userId) : ''}
                      disabled={busy === st.id}
                      onChange={e => void choose(st, e.target.value)}
                      aria-label={`WA Reach person for ${staffLabel(st)}`}
                    >
                      <option value="">Choose a person…</option>
                      {team.map(m => (
                        <option key={m.id} value={m.id}>
                          {memberLabel(m)}
                        </option>
                      ))}
                      <option value="ignore">Ignore their calls</option>
                    </select>
                    {st.waiting > 0 && (
                      <div className="small warn-text">
                        {st.waiting} call{st.waiting === 1 ? '' : 's'} waiting. They're kept once you choose.
                      </div>
                    )}
                    {st.leftTeam && <div className="small warn-text">The person chosen is no longer in your team: choose again.</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ServiceModal({ service, team, onClose, onChanged }: { service: CallService; team: TeamMember[]; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const { confirm, dialog } = useConfirm();
  // Poll while open, so the first delivery shows up by itself.
  const { data } = useApi<{ items: CallService[] }>('/api/call-services', { poll: 5_000 });
  const live = data?.items.find(s => s.id === service.id) ?? service;
  const refresh = () => onChanged();

  const toggle = async () => {
    try {
      await put(`/api/call-services/${live.id}`, { active: !live.active });
      refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  const reset = async () => {
    if (
      !(await confirm('Make a new link and header?', `The current ones stop working at once. Paste the new ones into ${live.name}, or its calls won't arrive.`, {
        confirmLabel: 'Make new ones',
        danger: true,
      }))
    )
      return;
    try {
      await post(`/api/call-services/${live.id}/reset`);
      toast.success('New link and header made. Paste them into the service now.');
      refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };
  const remove = async () => {
    if (
      !(await confirm(`Disconnect ${live.name}?`, 'Its link stops working. Calls already kept stay on the Calls page and next to each lead.', {
        confirmLabel: 'Disconnect',
        danger: true,
      }))
    )
      return;
    try {
      await del(`/api/call-services/${live.id}`);
      onClose();
      refresh();
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <Modal title={`${live.name}: calls from a calling service`} wide onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="stack">
        {live.provider === 'superfone' ? <SuperfoneSteps service={live} /> : <GenericSteps service={live} onChanged={refresh} />}
        {live.provider === 'generic' && (
          <>
            <div className="divider" />
            <FieldChoices key={`${live.mapping ? 'm' : 'n'}${live.sample ? 's' : ''}`} service={live} onChanged={refresh} />
          </>
        )}
        <div className="divider" />
        <WhoIsWho service={live} team={team} onChanged={refresh} />
        <div className="divider" />
        <div className="row wrap" style={{ gap: 8 }}>
          <Button size="sm" onClick={() => void toggle()}>
            {live.active ? 'Switch off' : 'Switch on'}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void reset()}>
            Make a new link and header
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void remove()}>
            Disconnect
          </Button>
        </div>
      </div>
      {dialog}
    </Modal>
  );
}

function EventsModal({ service, onClose }: { service: CallService; onClose: () => void }) {
  const { data, error } = useApi<{ items: CallServiceEvent[] }>(`/api/call-services/${service.id}/events`, { poll: 10_000 });
  return (
    <Modal title={`${service.name}: delivery log`} wide onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="stack">
        <p className="small secondary" style={{ margin: 0 }}>
          The newest 100 deliveries and what became of each, kept 30 days. Calls with numbers that aren't leads are listed without any detail: nothing about them is
          kept.
        </p>
        <ErrorNote error={error} />
        {!data ? (
          !error && <Loading />
        ) : data.items.length === 0 ? (
          <p className="muted">Nothing received yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>What happened</th>
                  <th>Lead</th>
                  <th>Staff</th>
                  <th>Call</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map(e => (
                  <tr key={e.id}>
                    <td className="small nowrap">{formatDateTime(e.at)}</td>
                    <td>
                      <Badge tone={eventLabel(e).tone}>{eventLabel(e).text}</Badge>
                      {e.detail && <div className="small muted">{e.detail}</div>}
                    </td>
                    <td className="small">{e.contactId ? <Link to={`/inbox/${e.contactId}`}>{e.contactName || 'Lead'}</Link> : '—'}</td>
                    <td className="small">{e.staffName || '—'}</td>
                    <td className="small">{e.direction ? `${DIRECTION_LABEL[e.direction]}${e.duration ? ` · ${formatCallLength(e.duration)}` : ''}` : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Modal>
  );
}
