import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Core } from '../context.js';
import { nowIso } from '../db/database.js';
import { badRequest, notFound } from '../lib/errors.js';
import { randomToken, safeEqual } from '../lib/crypto.js';
import { normalizePhone } from '../lib/phone.js';
import { SecretBox } from '../lib/secret-box.js';
import { downloadPublic, UnsafeLinkError } from '../lib/safe-download.js';
import { zonedTimeToUtc } from '../lib/time.js';
import { sniffAudio, type CallDirection } from './calls.js';
import type { SettingsService } from './settings.js';
import type { ContactsService } from './contacts.js';

/**
 * Calls from a calling service: a virtual number (Superfone, or any service that can send a webhook)
 * that the team calls through, so the phone's own call log never shows the customer's number and the
 * phone app can't see those calls. The service sends each call to a private link of the business's,
 * with a secret header; the call is kept beside the phone app's calls, under the team member the
 * service's staff member is matched to ("who is who").
 *
 * The same rules as the phone app: only calls with a saved lead's number are kept — nothing about
 * any other call is stored — and recordings follow the business's retention. This adds to the phone
 * app; it changes nothing about it.
 */

export type CallProvider = 'superfone' | 'generic';
export interface TeamPerson {
  id: number;
  name: string | null;
  email: string;
}

const DAY = 86_400_000;
/** The delivery log (and calls waiting for "who is who") is kept this long. */
const KEEP_EVENTS_MS = 30 * DAY;
/** Recording links stop working after about a week (Superfone's do). */
const RECORDING_LINK_MS = 7 * DAY;
const RECORDING_TRIES = 4;
const MAX_RECORDING_BYTES = 60 * 1024 * 1024;
const MAX_SERVICES = 5;
const MAX_SAMPLE_FIELDS = 150;

const PROVIDER_NAMES: Record<CallProvider, string> = { superfone: 'Superfone', generic: 'Calling service' };

interface ServiceRow {
  id: number;
  provider: CallProvider;
  name: string;
  token: string;
  secret: string;
  require_header: number;
  mapping: string | null;
  sample: string | null;
  active: number;
  created_at: string;
  updated_at: string;
  last_event_at: string | null;
  last_call_at: string | null;
  removed_at: string | null;
}

interface StaffRow {
  id: number;
  service_id: number;
  staff_key: string;
  staff_name: string | null;
  staff_phone: string | null;
  user_id: number | null;
  ignored: number;
  calls_seen: number;
  first_seen_at: string;
  last_seen_at: string;
}

interface EventRow {
  id: number;
  service_id: number;
  /** call / recording: a notification from the service. download: fetching a call's recording. */
  kind: 'call' | 'recording' | 'download' | 'other';
  external_id: string | null;
  staff_key: string | null;
  contact_id: number | null;
  status: EventStatus;
  detail: string | null;
  payload: string | null;
  call_id: number | null;
  attempts: number;
  received_at: string;
}

/**
 * saved: a new call was kept. updated: the service's final record of a call already kept.
 * duplicate: sent again, nothing new. not_lead: not a lead's number, so nothing was kept.
 * waiting_staff: kept aside until the admin says who the staff member is. ignored: not a call event,
 * or from staff set to be ignored. unreadable: the delivery didn't say what it needed to.
 * sample: a delivery to choose the fields from ("Other service" not set up yet).
 * download / failed: a recording waiting to be downloaded, or given up on. done: nothing to do.
 */
export type EventStatus = 'saved' | 'updated' | 'duplicate' | 'not_lead' | 'waiting_staff' | 'ignored' | 'unreadable' | 'sample' | 'download' | 'failed' | 'done';

/** One call as the service described it, before it's matched to a lead and a team member. */
export interface ParsedCall {
  externalId: string | null;
  customer: string;
  /** The staff member's number (or id, or email, for other services). */
  staffPhone: string | null;
  staffName: string | null;
  direction: CallDirection;
  startedAt: string;
  /** Talk time in seconds; 0 when nobody answered. */
  duration: number;
  recordingUrl: string | null;
  /** The service's finished record of the call: its direction and talk time win over earlier ones. */
  final: boolean;
}

type Parsed = { kind: 'call'; call: ParsedCall } | { kind: 'ignored'; detail: string } | { kind: 'unreadable'; detail: string };

// ---------------------------------------------------------------- "Other service": which field is which

const fieldPath = z.string().trim().min(1).max(200);
const valueList = z.string().trim().min(1).max(200);
export const mappingSchema = z.object({
  /** The customer's number. */
  customer: fieldPath,
  /** The team member's number, id or email at the service. */
  staff: fieldPath.nullish(),
  staffName: fieldPath.nullish(),
  startedAt: fieldPath.nullish(),
  /** Talk time, in seconds (or 00:03:25). */
  duration: fieldPath.nullish(),
  /** Calls whose field has one of these values (comma separated) came in; the rest went out. */
  direction: z.object({ path: fieldPath, incoming: valueList }).nullish(),
  /** Calls whose field has one of these values were answered. Without it: answered when talk time > 0. */
  answered: z.object({ path: fieldPath, values: valueList }).nullish(),
  recording: fieldPath.nullish(),
  callId: fieldPath.nullish(),
});
export type CallMapping = z.infer<typeof mappingSchema>;

const createSchema = z.object({
  provider: z.enum(['superfone', 'generic']),
  name: z.string().trim().min(1).max(60).optional(),
});
const updateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  active: z.boolean().optional(),
  requireHeader: z.boolean().optional(),
  mapping: mappingSchema.nullable().optional(),
});
const staffSchema = z.object({
  userId: z.number().int().positive().nullable().optional(),
  ignored: z.boolean().optional(),
});

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): string | null => {
  if (typeof v === 'string') return v.trim() ? v.trim().slice(0, 500) : null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};
/** Seconds from 205, "205" or "00:03:25". */
const seconds = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v !== 'string' || !v.trim()) return null;
  const hms = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(v.trim());
  if (hms) return hms[3] !== undefined ? Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]) : Number(hms[1]) * 60 + Number(hms[2]);
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The value at a dotted path ("call.agent.phone", "legs.0.number"); own fields only. */
export function valueAt(body: unknown, path: string): unknown {
  let current: unknown = body;
  for (const part of path.split('.')) {
    if (Array.isArray(current) && /^\d{1,3}$/.test(part)) current = current[Number(part)];
    else if (isObj(current) && Object.hasOwn(current, part)) current = current[part];
    else return undefined;
  }
  return current;
}

/** Every field of a delivery as path → value, for choosing which field is which. */
export function flatten(body: unknown): Array<{ path: string; value: string }> {
  const out: Array<{ path: string; value: string }> = [];
  const walk = (value: unknown, prefix: string, depth: number) => {
    if (out.length >= MAX_SAMPLE_FIELDS) return;
    if (isObj(value) || Array.isArray(value)) {
      if (depth >= 5) return;
      const entries: Array<[string, unknown]> = Array.isArray(value) ? value.slice(0, 5).map((x, i) => [String(i), x]) : Object.entries(value);
      for (const [key, inner] of entries) if (!key.includes('.')) walk(inner, prefix ? `${prefix}.${key}` : key, depth + 1);
      return;
    }
    if (prefix) out.push({ path: prefix, value: value === null || value === undefined ? '' : String(value).slice(0, 200) });
  };
  walk(body, '', 0);
  return out;
}

const sane = (ms: number): string | null => (ms > Date.UTC(2015, 0, 1) && ms < Date.UTC(2100, 0, 1) ? new Date(ms).toISOString() : null);

/** A call's time: ISO (a time with no zone is the business's local time), "16-12-2026 14:05", or epoch seconds/ms. */
export function parseCallTime(value: unknown, timeZone: string): string | null {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d{9,13}$/.test(value.trim()))) {
    const n = Number(value);
    return sane(n < 1e11 ? n * 1000 : n);
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const s = value.trim();
  const ymd = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/.exec(s);
  if (ymd) return sane(zonedTimeToUtc(+ymd[1], +ymd[2], +ymd[3], +ymd[4], +ymd[5], +(ymd[6] ?? 0), timeZone).getTime());
  const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (dmy) return sane(zonedTimeToUtc(+dmy[3], +dmy[2], +dmy[1], +dmy[4], +dmy[5], +(dmy[6] ?? 0), timeZone).getTime());
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? null : sane(ms);
}

// ---------------------------------------------------------------- Superfone

/** A Superfone field: at the top of the delivery (as documented), or inside a wrapper object. */
function superfoneField(body: Json, key: string): unknown {
  if (body[key] !== undefined) return body[key];
  for (const wrapper of ['data', 'payload', 'cdr', 'call']) {
    const inner = body[wrapper];
    if (isObj(inner) && inner[key] !== undefined) return inner[key];
  }
  return undefined;
}

/** Superfone's "All calls", "Missed call" and "Recording available" notifications. */
export function parseSuperfone(body: unknown, timeZone: string, receivedAt: string): Parsed {
  if (!isObj(body)) return { kind: 'unreadable', detail: 'The delivery was not JSON' };
  const f = (key: string) => superfoneField(body, key);
  const event = (text(f('event')) ?? '').toUpperCase();
  const recordingEvent = event === 'CDR_RECORDING_AVAILABLE';
  if (event !== 'ALL_CALLS' && event !== 'MISSED_CALL' && !recordingEvent) {
    return { kind: 'ignored', detail: event ? `"${event.slice(0, 40)}" is not used: only All calls, Missed call and Recording available are` : 'The delivery had no event name' };
  }
  let customer = text(f('cdr_phone'));
  const phones = f('contact_phones');
  if (!customer && Array.isArray(phones) && isObj(phones[0])) customer = text(phones[0].phone);
  if (!customer) return { kind: 'unreadable', detail: 'The delivery had no customer number (cdr_phone)' };
  const type = (text(f('cdr_call_type')) ?? '').toUpperCase();
  const disposition = (text(f('cdr_disposition')) ?? '').toUpperCase();
  const talk = Math.max(0, Math.min(DAY / 1000, Math.round(seconds(f('cdr_duration')) ?? 0)));
  const answeredAt = f('cdr_answer');
  let answered: boolean;
  if (event === 'MISSED_CALL') answered = false;
  // A recording means people talked; its other fields may not be final yet ("All calls" has those).
  else if (recordingEvent) answered = true;
  // Answered by the menu (IVR) alone, busy, not picked up, cancelled...: nobody talked.
  else if (disposition) answered = disposition === 'ANSWER' || disposition === 'ANSWERED';
  else answered = !!text(answeredAt) && talk > 0;
  let direction: CallDirection;
  if (type === 'OUTBOUND') direction = 'outgoing';
  else if (type === 'INBOUND') direction = answered ? 'incoming' : 'missed';
  else if (event === 'MISSED_CALL') direction = 'missed';
  else return { kind: 'unreadable', detail: 'The delivery did not say whether the call came in or went out (cdr_call_type)' };
  const staffName = [text(f('staff_first_name')), text(f('staff_last_name'))].filter(Boolean).join(' ') || null;
  const uuid = text(f('cdr_uuid'));
  const cdrId = text(f('cdr_id'));
  const recordingOk = (text(f('cdr_recording_status')) ?? 'OK').toUpperCase() === 'OK';
  return {
    kind: 'call',
    call: {
      externalId: (uuid ?? (cdrId ? `id:${cdrId}` : null))?.slice(0, 120) ?? null,
      customer,
      staffPhone: text(f('staff_phone')),
      staffName,
      direction,
      duration: answered ? talk : 0,
      startedAt: parseCallTime(f('cdr_start'), timeZone) ?? parseCallTime(answeredAt, timeZone) ?? parseCallTime(f('cdr_end'), timeZone) ?? receivedAt,
      recordingUrl: recordingEvent && recordingOk ? text(f('cdr_recording_url')) : null,
      final: !recordingEvent,
    },
  };
}

// ---------------------------------------------------------------- any other service

const listHas = (value: unknown, list: string): boolean => {
  const v = (text(value) ?? '').toLowerCase();
  return !!v && list.split(',').some(item => item.trim().toLowerCase() === v);
};

/** A delivery from any service, read with the fields the admin chose. */
export function parseGeneric(body: unknown, mapping: CallMapping, timeZone: string, receivedAt: string): Parsed {
  if (!isObj(body) && !Array.isArray(body)) return { kind: 'unreadable', detail: 'The delivery had no fields' };
  const at = (path?: string | null) => (path ? valueAt(body, path) : undefined);
  const customer = text(at(mapping.customer));
  if (!customer) return { kind: 'unreadable', detail: `No customer number in "${mapping.customer}"` };
  const talk = Math.max(0, Math.min(DAY / 1000, Math.round(seconds(at(mapping.duration)) ?? 0)));
  const answered = mapping.answered ? listHas(at(mapping.answered.path), mapping.answered.values) : talk > 0;
  const incoming = mapping.direction ? listHas(at(mapping.direction.path), mapping.direction.incoming) : false;
  const recording = text(at(mapping.recording));
  return {
    kind: 'call',
    call: {
      externalId: text(at(mapping.callId))?.slice(0, 120) ?? null,
      customer,
      staffPhone: text(at(mapping.staff)),
      staffName: text(at(mapping.staffName)),
      direction: incoming ? (answered ? 'incoming' : 'missed') : 'outgoing',
      duration: answered ? talk : 0,
      startedAt: parseCallTime(at(mapping.startedAt), timeZone) ?? receivedAt,
      recordingUrl: recording && /^https:\/\//i.test(recording) ? recording : null,
      final: true,
    },
  };
}

/** A first guess at which field is which, from the field names and values of a delivery. */
export function guessMapping(body: unknown, timeZone: string): Partial<CallMapping> {
  const fields = flatten(body);
  const last = (path: string) => (path.split('.').pop() ?? '').toLowerCase();
  const phoneLike = (v: string) => /^\+?[\d\s()-]{8,20}$/.test(v) && v.replace(/\D/g, '').length >= 8;
  const find = (test: (key: string, value: string) => boolean) => fields.find(f => test(last(f.path), f.value))?.path ?? null;
  const staffish = /agent|staff|user|executive|employee|virtual|did|exophone|business|operator|caller_?id|^from_number_business/;
  const customer =
    find((k, v) => phoneLike(v) && /customer|client|contact|lead|cdr_phone|phone|mobile|caller|from|to|destination|number/.test(k) && !staffish.test(k)) ??
    find((k, v) => phoneLike(v) && !staffish.test(k));
  const durationPath = find((k, v) => /talk|billsec|conversation|bill_?sec/.test(k) && seconds(v) !== null) ?? find((k, v) => /duration/.test(k) && seconds(v) !== null);
  const directionField = fields.find(f => /direction|call_?type|^type$/.test(last(f.path)));
  const statusPath = find(k => /status|disposition|answered|outcome|result/.test(k));
  const incomingWord = directionField && /^(in|inbound|incoming)$/i.test(directionField.value) ? directionField.value : 'inbound, incoming, in';
  return {
    customer: customer ?? undefined,
    staff: find(k => /agent|staff|user|executive|employee/.test(k) && /phone|number|mobile|id|email/.test(k)),
    staffName: find(k => /agent|staff|user|executive|employee/.test(k) && /name/.test(k)),
    startedAt: find((k, v) => /start|begin|time|date|created/.test(k) && parseCallTime(v, timeZone) !== null),
    duration: durationPath,
    direction: directionField ? { path: directionField.path, incoming: incomingWord } : null,
    answered: statusPath ? { path: statusPath, values: 'answered, completed, answer, connected' } : null,
    recording: find((k, v) => /^https:\/\//i.test(v) && /record|audio|url|file|media/.test(k)),
    callId: find(k => /call_?id|call_?sid|uuid|^sid$|cdr_id|^id$/.test(k)),
  };
}

/** Who made or took the call at the service: their number, else their id or email, else their name. */
function staffKeyOf(call: ParsedCall, country: string): string {
  if (call.staffPhone) {
    const phone = /^\+?[\d\s()-]{7,20}$/.test(call.staffPhone) ? normalizePhone(call.staffPhone, country) : null;
    if (phone?.ok) return `p:${phone.phone}`;
    return `v:${call.staffPhone.toLowerCase().slice(0, 120)}`;
  }
  if (call.staffName) return `n:${call.staffName.toLowerCase().replace(/\s+/g, ' ').slice(0, 120)}`;
  return '';
}

const sameName = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');

function parseStoredCall(payload: string | null): ParsedCall | null {
  if (!payload) return null;
  try {
    const call = JSON.parse(payload) as ParsedCall;
    return typeof call.customer === 'string' && typeof call.startedAt === 'string' ? call : null;
  } catch {
    return null;
  }
}

export interface CallServiceView {
  id: number;
  provider: CallProvider;
  name: string;
  active: boolean;
  requireHeader: boolean;
  /** The private link the service sends calls to (null until the server's public address is set). */
  url: string | null;
  header: { name: 'Authorization'; value: string };
  createdAt: string;
  lastEventAt: string | null;
  lastCallAt: string | null;
  calls7d: number;
  waiting: number;
  staff: Array<{
    id: number;
    key: string;
    name: string | null;
    phone: string | null;
    userId: number | null;
    ignored: boolean;
    calls: number;
    lastSeenAt: string;
    waiting: number;
    /** The matched person is no longer in the team. */
    leftTeam: boolean;
  }>;
  mapping: CallMapping | null;
  /** The newest delivery's fields, kept until the fields are chosen ("Other service"). */
  sample: Array<{ path: string; value: string }> | null;
  guess: Partial<CallMapping> | null;
}

interface Outcome {
  kind: EventRow['kind'];
  status: EventStatus;
  detail?: string | null;
  staffKey?: string | null;
  contactId?: number | null;
  externalId?: string | null;
  callId?: number | null;
  payload?: string | null;
}

export class CallServicesService {
  private readonly box: SecretBox;
  private working: Promise<void> | null = null;
  /** Fetches a recording from the service's link (a stand-in in tests). */
  fetchRecording: (url: string) => Promise<Buffer> = url => downloadPublic(url, { maxBytes: MAX_RECORDING_BYTES, timeoutMs: 120_000 });

  constructor(
    private readonly core: Core,
    private readonly settings: SettingsService,
    private readonly contacts: ContactsService,
    private readonly team: () => TeamPerson[],
  ) {
    this.box = new SecretBox(core.config.appSecret, 'wa-reach/call-services/v1');
  }

  private now(): string {
    return nowIso(this.core.clock());
  }

  private get dir(): string {
    return join(dirname(this.core.config.mediaDir), 'call-recordings');
  }

  private url(token: string): string | null {
    return this.core.config.callHookUrl ? `${this.core.config.callHookUrl}/${token}` : null;
  }

  private secretOf(row: ServiceRow): string {
    return this.box.open(row.secret, `call-service/${row.token}`);
  }

  private row(id: number): ServiceRow {
    const row = this.core.db.get<ServiceRow>('SELECT * FROM call_services WHERE id = ? AND removed_at IS NULL', id);
    if (!row) throw notFound('Calling service');
    return row;
  }

  private mappingOf(row: ServiceRow): CallMapping | null {
    if (!row.mapping) return null;
    const parsed = mappingSchema.safeParse(JSON.parse(row.mapping));
    return parsed.success ? parsed.data : null;
  }

  // ---------------------------------------------------------------- for the admin

  list(): CallServiceView[] {
    const members = new Set(this.team().map(m => m.id));
    const since = nowIso(new Date(this.core.clock().getTime() - 7 * DAY));
    const tz = this.settings.get().timezone;
    return this.core.db.all<ServiceRow>('SELECT * FROM call_services WHERE removed_at IS NULL ORDER BY id').map(row => {
      const waitingBy = new Map(
        this.core.db
          .all<{ staff_key: string; n: number }>(
            "SELECT staff_key, COUNT(*) AS n FROM call_service_events WHERE service_id = ? AND status = 'waiting_staff' GROUP BY staff_key",
            row.id,
          )
          .map(r => [r.staff_key, r.n]),
      );
      const staff = this.core.db.all<StaffRow>('SELECT * FROM call_service_staff WHERE service_id = ? ORDER BY last_seen_at DESC', row.id).map(st => ({
        id: st.id,
        key: st.staff_key,
        name: st.staff_name,
        phone: st.staff_phone,
        userId: st.user_id,
        ignored: !!st.ignored,
        calls: st.calls_seen,
        lastSeenAt: st.last_seen_at,
        waiting: waitingBy.get(st.staff_key) ?? 0,
        leftTeam: st.user_id !== null && !members.has(st.user_id),
      }));
      const sample = row.sample ? (JSON.parse(row.sample) as unknown) : null;
      return {
        id: row.id,
        provider: row.provider,
        name: row.name,
        active: !!row.active,
        requireHeader: row.provider === 'superfone' || !!row.require_header,
        url: this.url(row.token),
        header: { name: 'Authorization' as const, value: `Bearer ${this.secretOf(row)}` },
        createdAt: row.created_at,
        lastEventAt: row.last_event_at,
        lastCallAt: row.last_call_at,
        calls7d: this.core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM calls WHERE service_id = ? AND started_at >= ?', row.id, since)?.n ?? 0,
        waiting: [...waitingBy.values()].reduce((a, b) => a + b, 0),
        staff,
        mapping: this.mappingOf(row),
        sample: sample ? flatten(sample) : null,
        guess: sample ? guessMapping(sample, tz) : null,
      };
    });
  }

  create(input: unknown): CallServiceView {
    const data = createSchema.parse(input);
    const count = this.core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM call_services WHERE removed_at IS NULL')?.n ?? 0;
    if (count >= MAX_SERVICES) throw badRequest(`Up to ${MAX_SERVICES} calling services can be connected`);
    const token = randomToken(32);
    const now = this.now();
    const id = this.core.db.run(
      'INSERT INTO call_services (provider, name, token, secret, require_header, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)',
      data.provider,
      data.name ?? PROVIDER_NAMES[data.provider],
      token,
      this.box.seal(randomToken(40), `call-service/${token}`),
      now,
      now,
    ).lastInsertRowid;
    return this.view(id);
  }

  private view(id: number): CallServiceView {
    const view = this.list().find(v => v.id === id);
    if (!view) throw notFound('Calling service');
    return view;
  }

  update(id: number, input: unknown): CallServiceView {
    const row = this.row(id);
    const data = updateSchema.parse(input);
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | number | null> = [this.now()];
    if (data.name !== undefined) sets.push('name = ?'), params.push(data.name);
    if (data.active !== undefined) sets.push('active = ?'), params.push(data.active ? 1 : 0);
    if (data.requireHeader !== undefined && row.provider === 'generic') sets.push('require_header = ?'), params.push(data.requireHeader ? 1 : 0);
    if (data.mapping !== undefined) {
      if (row.provider !== 'generic') throw badRequest('Superfone needs no field choices');
      // Once the fields are chosen, the sample delivery (which may hold numbers that aren't leads) goes.
      sets.push('mapping = ?', 'sample = NULL'), params.push(data.mapping ? JSON.stringify(data.mapping) : null);
    }
    this.core.db.run(`UPDATE call_services SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    return this.view(id);
  }

  /** A new link and secret: the old ones stop working at once (for when they were shared by mistake). */
  resetLink(id: number): CallServiceView {
    this.row(id);
    const token = randomToken(32);
    this.core.db.run(
      'UPDATE call_services SET token = ?, secret = ?, updated_at = ? WHERE id = ?',
      token,
      this.box.seal(randomToken(40), `call-service/${token}`),
      this.now(),
      id,
    );
    return this.view(id);
  }

  /** Disconnect: the link stops working; calls already kept stay, under the service's name. */
  remove(id: number): void {
    this.row(id);
    this.core.db.tx(() => {
      const token = `x${randomToken(31)}`;
      this.core.db.run(
        'UPDATE call_services SET removed_at = ?, active = 0, token = ?, secret = ?, sample = NULL, updated_at = ? WHERE id = ?',
        this.now(),
        token,
        this.box.seal(randomToken(40), `call-service/${token}`),
        this.now(),
        id,
      );
      this.core.db.run('DELETE FROM call_service_events WHERE service_id = ?', id);
      this.core.db.run('DELETE FROM call_service_staff WHERE service_id = ?', id);
    });
  }

  /**
   * Who a staff member at the service is in the team, or that their calls are ignored. Their calls
   * waiting for this are kept now; calls already kept under someone else move to the new person.
   */
  setStaff(serviceId: number, staffId: number, input: unknown): { stored: number; moved: number } {
    const service = this.row(serviceId);
    const staff = this.core.db.get<StaffRow>('SELECT * FROM call_service_staff WHERE id = ? AND service_id = ?', staffId, serviceId);
    if (!staff) throw notFound('Staff member');
    const data = staffSchema.parse(input);
    const ignored = !!data.ignored;
    const userId = ignored ? null : (data.userId ?? null);
    if (userId && !this.team().some(m => m.id === userId)) throw badRequest('That person is not in your team (Account & billing → Team)');
    this.core.db.run('UPDATE call_service_staff SET user_id = ?, ignored = ? WHERE id = ?', userId, ignored ? 1 : 0, staff.id);
    let moved = 0;
    let stored = 0;
    if (ignored) {
      this.core.db.run(
        "UPDATE call_service_events SET status = 'ignored', payload = NULL, detail = 'Set to be ignored (Who is who)' WHERE service_id = ? AND staff_key = ? AND status = 'waiting_staff'",
        serviceId,
        staff.staff_key,
      );
    }
    if (userId) {
      if (staff.user_id && staff.user_id !== userId) {
        moved = this.core.db.run('UPDATE OR IGNORE calls SET user_id = ? WHERE service_id = ? AND staff_key = ?', userId, serviceId, staff.staff_key).changes;
      }
      const waiting = this.core.db.all<EventRow>(
        "SELECT * FROM call_service_events WHERE service_id = ? AND staff_key = ? AND status = 'waiting_staff' ORDER BY id",
        serviceId,
        staff.staff_key,
      );
      for (const event of waiting) {
        const call = parseStoredCall(event.payload);
        if (!call) {
          this.core.db.run("UPDATE call_service_events SET status = 'unreadable', payload = NULL WHERE id = ?", event.id);
          continue;
        }
        const result = this.handle(service, call, event.id);
        if (result.result === 'saved' || result.result === 'updated') stored++;
      }
    }
    if (stored) void this.work().catch(() => undefined);
    return { stored, moved };
  }

  /** The newest deliveries, for the admin to see what arrived and what became of it. */
  events(serviceId: number) {
    this.row(serviceId);
    const rows = this.core.db.all<
      EventRow & { contact_name: string | null; staff_name: string | null; direction: CallDirection | null; duration: number | null }
    >(
      `SELECT e.*, c.name AS contact_name, st.staff_name, k.direction, k.duration FROM call_service_events e
         LEFT JOIN contacts c ON c.id = e.contact_id
         LEFT JOIN calls k ON k.id = e.call_id
         LEFT JOIN call_service_staff st ON st.service_id = e.service_id AND st.staff_key = e.staff_key
        WHERE e.service_id = ? ORDER BY e.id DESC LIMIT 100`,
      serviceId,
    );
    return {
      items: rows.map(r => ({
        id: r.id,
        at: r.received_at,
        kind: r.kind,
        status: r.status,
        detail: r.detail,
        contactId: r.contact_id,
        contactName: r.contact_name,
        staffName: r.staff_name,
        callId: r.call_id,
        direction: r.direction,
        duration: r.duration,
      })),
    };
  }

  // ---------------------------------------------------------------- from the service

  /** The service for a link token, or null. Switched-off services are returned (the route says so). */
  byToken(token: string): ServiceRow | null {
    if (!/^[A-Za-z0-9]{32}$/.test(token)) return null;
    const row = this.core.db.get<ServiceRow>('SELECT * FROM call_services WHERE token = ? AND removed_at IS NULL', token);
    return row && safeEqual(row.token, token) ? row : null;
  }

  /** The delivery carries the service's secret header ("Authorization: Bearer <secret>"). */
  authorized(row: ServiceRow, header: string | string[] | undefined): boolean {
    if (row.provider === 'generic' && !row.require_header) return true;
    if (typeof header !== 'string') return false;
    const given = header.trim().replace(/^bearer\s+/i, '');
    return given.length > 0 && safeEqual(given, this.secretOf(row));
  }

  /** One delivery from the service. Quick: a recording is downloaded afterwards (work()). */
  receive(row: ServiceRow, body: unknown): { ok: boolean; result: EventStatus; error?: string } {
    const now = this.now();
    this.core.db.run('UPDATE call_services SET last_event_at = ? WHERE id = ?', now, row.id);
    const timeZone = this.settings.get().timezone;
    let parsed: Parsed;
    if (row.provider === 'superfone') {
      parsed = parseSuperfone(body, timeZone, now);
    } else {
      const mapping = this.mappingOf(row);
      if (!mapping) {
        this.keepSample(row.id, body);
        this.log(row.id, null, { kind: 'other', status: 'sample', detail: 'Received. Choose which field is which to start keeping calls.' });
        return { ok: true, result: 'sample' };
      }
      parsed = parseGeneric(body, mapping, timeZone, now);
      if (parsed.kind === 'unreadable') this.keepSample(row.id, body);
    }
    if (parsed.kind !== 'call') {
      this.log(row.id, null, { kind: 'other', status: parsed.kind, detail: parsed.detail });
      return parsed.kind === 'ignored' ? { ok: true, result: 'ignored' } : { ok: false, result: 'unreadable', error: parsed.detail };
    }
    return this.handle(row, parsed.call, null);
  }

  private keepSample(serviceId: number, body: unknown): void {
    const json = JSON.stringify(body ?? null);
    if (json.length <= 64 * 1024) this.core.db.run('UPDATE call_services SET sample = ? WHERE id = ?', json, serviceId);
  }

  private log(serviceId: number, replay: number | null, outcome: Outcome): void {
    if (replay) {
      this.core.db.run(
        'UPDATE call_service_events SET status = ?, detail = ?, call_id = ?, contact_id = COALESCE(?, contact_id), payload = ? WHERE id = ?',
        outcome.status,
        outcome.detail ?? null,
        outcome.callId ?? null,
        outcome.contactId ?? null,
        outcome.payload ?? null,
        replay,
      );
      return;
    }
    this.core.db.run(
      `INSERT INTO call_service_events (service_id, kind, external_id, staff_key, contact_id, status, detail, payload, call_id, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      serviceId,
      outcome.kind,
      outcome.externalId ?? null,
      outcome.staffKey ?? null,
      outcome.contactId ?? null,
      outcome.status,
      outcome.detail ?? null,
      outcome.payload ?? null,
      outcome.callId ?? null,
      this.now(),
    );
  }

  /** The service's staff member, recorded the first time they're seen and matched by name when that's certain. */
  private staffRow(serviceId: number, key: string, call: ParsedCall, isNew: boolean, replay: boolean): StaffRow {
    if (!replay) {
      const now = this.now();
      this.core.db.run(
        `INSERT INTO call_service_staff (service_id, staff_key, staff_name, staff_phone, calls_seen, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (service_id, staff_key) DO UPDATE SET staff_name = COALESCE(excluded.staff_name, staff_name),
           staff_phone = COALESCE(excluded.staff_phone, staff_phone), calls_seen = calls_seen + excluded.calls_seen, last_seen_at = excluded.last_seen_at`,
        serviceId,
        key,
        call.staffName,
        key.startsWith('p:') ? key.slice(2) : key.startsWith('v:') ? call.staffPhone : null,
        isNew ? 1 : 0,
        now,
        now,
      );
    }
    const row = this.core.db.get<StaffRow>('SELECT * FROM call_service_staff WHERE service_id = ? AND staff_key = ?', serviceId, key);
    if (!row) throw new Error('Staff row missing');
    if (!row.user_id && !row.ignored && key && row.staff_name) {
      // Matched only when exactly one person in the team has exactly this name; otherwise the admin says.
      const same = this.team().filter(m => m.name && sameName(m.name, row.staff_name!));
      if (same.length === 1) {
        this.core.db.run('UPDATE call_service_staff SET user_id = ? WHERE id = ?', same[0].id, row.id);
        row.user_id = same[0].id;
      }
    }
    return row;
  }

  /** A call from the service: kept under its lead and team member, made to wait, or dropped (not a lead). */
  private handle(service: ServiceRow, call: ParsedCall, replay: number | null): { ok: boolean; result: EventStatus } {
    const country = this.settings.get().defaultCountry;
    const kind: EventRow['kind'] = call.final ? 'call' : 'recording';
    const phone = normalizePhone(call.customer, country);
    const contact = phone.ok ? this.contacts.findByPhone(phone.phone) : undefined;
    if (!phone.ok || !contact || !contact.saved) {
      // Not a lead's number: nothing about the call is kept, as with the phone app.
      this.log(service.id, replay, { kind, status: 'not_lead' });
      return { ok: true, result: 'not_lead' };
    }
    const staffKey = staffKeyOf(call, country);
    const known = call.externalId
      ? !!this.core.db.get('SELECT 1 FROM calls WHERE service_id = ? AND external_id = ?', service.id, call.externalId) ||
        !!this.core.db.get("SELECT 1 FROM call_service_events WHERE service_id = ? AND external_id = ? AND status = 'waiting_staff'", service.id, call.externalId)
      : false;
    const staff = this.staffRow(service.id, staffKey, call, !known, replay !== null);
    const base = { kind, staffKey, contactId: contact.id, externalId: call.externalId };
    if (staff.ignored) {
      this.log(service.id, replay, { ...base, status: 'ignored', detail: 'From staff set to be ignored (Who is who)' });
      return { ok: true, result: 'ignored' };
    }
    const members = new Set(this.team().map(m => m.id));
    let userId: number | null = null;
    let callStaffKey: string | null = staffKey;
    if (!staffKey && contact.assigned_to && members.has(contact.assigned_to)) {
      // Nobody at the service took it (a missed call): it's the lead's person's to call back.
      userId = contact.assigned_to;
      callStaffKey = null;
    } else if (staff.user_id && members.has(staff.user_id)) {
      userId = staff.user_id;
    }
    if (!userId) {
      // Kept aside (only the call's own details) until the admin says who this is.
      this.log(service.id, replay, { ...base, status: 'waiting_staff', payload: JSON.stringify(call) });
      return { ok: true, result: 'waiting_staff' };
    }

    const now = this.now();
    // As with the phone app, only a call someone answered has a recording worth keeping. (Superfone's
    // "Recording available" can come before its final record, with the talk time not filled in yet.)
    const wantsRecording = !!call.recordingUrl && (call.duration > 0 || !call.final);
    let status: EventStatus;
    let callId: number;
    const existing = call.externalId
      ? this.core.db.get<{ id: number; direction: CallDirection; duration: number; recording_status: string }>(
          'SELECT id, direction, duration, recording_status FROM calls WHERE service_id = ? AND external_id = ?',
          service.id,
          call.externalId,
        )
      : undefined;
    if (existing) {
      callId = existing.id;
      if (call.final && (existing.direction !== call.direction || existing.duration !== call.duration)) {
        this.core.db.run(
          `UPDATE calls SET direction = ?, duration = ?,
             recording_status = CASE WHEN recording_status = 'none' AND ? > 0 AND ? = 'superfone' THEN 'pending' ELSE recording_status END
           WHERE id = ?`,
          call.direction,
          call.duration,
          call.duration,
          service.provider,
          callId,
        );
        status = 'updated';
      } else {
        status = 'duplicate';
      }
    } else {
      // Superfone sends a recording of answered calls separately when the account records calls.
      const recording = wantsRecording || (call.duration > 0 && service.provider === 'superfone') ? 'pending' : 'none';
      const result = this.core.db.run(
        `INSERT INTO calls (device_id, user_id, contact_id, phone, direction, started_at, duration, recording_status, created_at, service_id, external_id, staff_key)
         VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        userId,
        contact.id,
        phone.phone,
        call.direction,
        call.startedAt,
        call.duration,
        recording,
        now,
        service.id,
        call.externalId,
        callStaffKey,
      );
      if (result.changes) {
        callId = result.lastInsertRowid;
        status = 'saved';
        this.core.db.run('UPDATE call_services SET last_call_at = ? WHERE id = ?', now, service.id);
      } else {
        // The same person's call with this number at this very time is already on record.
        callId = this.core.db.get<{ id: number }>('SELECT id FROM calls WHERE user_id = ? AND phone = ? AND started_at = ?', userId, phone.phone, call.startedAt)?.id ?? 0;
        status = 'duplicate';
      }
    }
    if (wantsRecording && callId) this.queueRecording(service.id, callId, call.recordingUrl!, { contactId: contact.id, staffKey: callStaffKey ?? staffKey });
    this.log(service.id, replay, { ...base, status, callId: callId || null });
    return { ok: true, result: status };
  }

  private queueRecording(serviceId: number, callId: number, url: string, about: { contactId: number; staffKey: string }): void {
    const current = this.core.db.get<{ recording_status: string; service_id: number | null }>('SELECT recording_status, service_id FROM calls WHERE id = ?', callId);
    // Never for a phone-app call, and not again once saved (or deleted by the business's retention).
    if (!current || current.service_id !== serviceId || current.recording_status === 'saved' || current.recording_status === 'deleted') return;
    if (this.core.db.get("SELECT 1 FROM call_service_events WHERE call_id = ? AND status = 'download'", callId)) return;
    if (current.recording_status === 'none') this.core.db.run("UPDATE calls SET recording_status = 'pending' WHERE id = ?", callId);
    this.log(serviceId, null, { kind: 'download', status: 'download', callId, contactId: about.contactId, staffKey: about.staffKey, payload: JSON.stringify({ url }) });
  }

  /** Downloads recordings waiting to be downloaded (after each delivery, and every few minutes). */
  work(): Promise<void> {
    if (!this.working) this.working = this.drain().finally(() => (this.working = null));
    return this.working;
  }

  private async drain(): Promise<void> {
    const tried = new Set<number>();
    for (let i = 0; i < 20; i++) {
      const job = this.core.db.get<EventRow>(
        `SELECT * FROM call_service_events WHERE status = 'download' AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT 1`,
        JSON.stringify([...tried]),
      );
      if (!job) return;
      tried.add(job.id);
      await this.download(job);
    }
  }

  private async download(job: EventRow): Promise<void> {
    const call = job.call_id
      ? this.core.db.get<{ id: number; recording_status: string }>('SELECT id, recording_status FROM calls WHERE id = ?', job.call_id)
      : undefined;
    let url: string | null = null;
    try {
      url = (JSON.parse(job.payload ?? '{}') as { url?: string }).url ?? null;
    } catch {
      url = null;
    }
    if (!call || !url || call.recording_status === 'saved' || call.recording_status === 'deleted') {
      this.core.db.run("UPDATE call_service_events SET status = 'done', payload = NULL WHERE id = ?", job.id);
      return;
    }
    try {
      const data = await this.fetchRecording(url);
      const kind = sniffAudio(data);
      if (!kind) throw new UnsafeLinkError('The link did not give a recording');
      mkdirSync(this.dir, { recursive: true });
      const file = `c${call.id}.${kind.ext}`;
      writeFileSync(join(this.dir, file), data, { mode: 0o600 });
      this.core.db.run(
        "UPDATE calls SET recording_status = 'saved', recording_file = ?, recording_mime = ?, recording_size = ? WHERE id = ? AND recording_status != 'deleted'",
        file,
        kind.mime,
        data.length,
        call.id,
      );
      this.core.db.run("UPDATE call_service_events SET status = 'saved', payload = NULL, detail = NULL, attempts = attempts + 1 WHERE id = ?", job.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const attempts = job.attempts + 1;
      const giveUp = error instanceof UnsafeLinkError || attempts >= RECORDING_TRIES || /expired|too large/.test(message);
      this.core.db.run(
        'UPDATE call_service_events SET status = ?, attempts = ?, detail = ?, payload = ? WHERE id = ?',
        giveUp ? 'failed' : 'download',
        attempts,
        message.slice(0, 300),
        giveUp ? null : job.payload,
        job.id,
      );
      if (giveUp) this.core.db.run("UPDATE calls SET recording_status = 'none' WHERE id = ? AND recording_status = 'pending'", call.id);
    }
  }

  /** Daily upkeep: the delivery log (with calls never matched to anyone) goes after 30 days. */
  prune(): void {
    const now = this.core.clock().getTime();
    this.core.db.run('DELETE FROM call_service_events WHERE received_at < ?', nowIso(new Date(now - KEEP_EVENTS_MS)));
    this.core.db.run(
      "UPDATE call_service_events SET status = 'failed', payload = NULL, detail = 'The recording link expired before it could be downloaded' WHERE status = 'download' AND received_at < ?",
      nowIso(new Date(now - RECORDING_LINK_MS)),
    );
  }
}
