import { useCallback, useEffect, useRef, useState } from 'react';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

type Listener = () => void;
const unauthorizedListeners = new Set<Listener>();
export function onUnauthorized(listener: Listener): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(path.startsWith('/') ? path : `/api/${path}`, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!response.ok) {
    if (response.status === 401 && !path.includes('/auth/')) unauthorizedListeners.forEach(l => l());
    const message = (data as { error?: string })?.error ?? `Request failed (${response.status})`;
    throw new ApiError(response.status, message, (data as { details?: unknown })?.details);
  }
  return data as T;
}

export const get = <T>(path: string) => api<T>('GET', path);
export const post = <T>(path: string, body: unknown = {}) => api<T>('POST', path, body);
export const patch = <T>(path: string, body: unknown) => api<T>('PATCH', path, body);
export const put = <T>(path: string, body: unknown) => api<T>('PUT', path, body);
export const del = <T>(path: string) => api<T>('DELETE', path);

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Fetch on mount and whenever `path` changes; `poll` refreshes in the background, keeping the old data on screen. */
export function useApi<T>(path: string | null, options: { poll?: number } = {}) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(!!path);
  const seq = useRef(0);

  const load = useCallback(
    async (quiet = false) => {
      if (!path) return;
      const id = ++seq.current;
      if (!quiet) setLoading(true);
      try {
        const result = await get<T>(path);
        if (id === seq.current) {
          setData(result);
          setError(null);
        }
      } catch (err) {
        if (id === seq.current) setError(errorMessage(err));
      } finally {
        if (id === seq.current) setLoading(false);
      }
    },
    [path],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!options.poll || !path) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, options.poll);
    return () => clearInterval(timer);
  }, [load, options.poll, path]);

  return { data, error, loading, reload: () => load(true), setData };
}

// ---------------------------------------------------------------- types (mirror the server)

export type Consent = 'opted_in' | 'unknown' | 'opted_out';
export type WaStatus = 'unknown' | 'valid' | 'invalid';

export interface Tag {
  id: number;
  name: string;
  color: string;
  count?: number;
}

export interface Contact {
  id: number;
  phone: string;
  name: string | null;
  email: string | null;
  attributes: Record<string, string>;
  consent: Consent;
  consentSource: string | null;
  consentAt: string | null;
  waStatus: WaStatus;
  waChatId: string | null;
  waCheckedAt: string | null;
  waCheckPending: boolean;
  source: string | null;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  leadStage: LeadStage;
  leadStageAt: string | null;
  leadRemark: string | null;
  leadRemarkBy: string | null;
  leadRemarkAt: string | null;
  channel: string;
  channelKey: string;
  /** False for people who only messaged in (Inbox only, not in Contacts). */
  saved: boolean;
  /** The number's country (ISO code), when known. */
  country: string | null;
  /** The team member this lead is given to, if any. */
  assignedTo: number | null;
  assignedAt: string | null;
  createdAt: string;
  updatedAt: string;
  tags: Tag[];
}

export type LeadStage = 'untouched' | 'warm' | 'cold' | 'closed';
export const LEAD_STAGES: Array<{ value: LeadStage; label: string }> = [
  { value: 'untouched', label: 'Untouched' },
  { value: 'warm', label: 'Warm' },
  { value: 'cold', label: 'Cold' },
  { value: 'closed', label: 'Closed' },
];

export interface LeadReport {
  range: { from: string | null; to: string | null };
  homeCountry: string;
  total: number;
  byStage: Record<LeadStage, number>;
  channels: Array<{ key: string; name: string; leads: number } & Record<LeadStage, number>>;
  funnel: Array<{ key: string; label: string; count: number }>;
  /** Custom fields the business shows as their own columns on the Leads page. */
  columns: string[];
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ContactFilter {
  q?: string;
  tagId?: number;
  consent?: Consent;
  waStatus?: WaStatus;
  segmentId?: number;
  stage?: LeadStage;
  channel?: string;
  /** Custom field key, optionally with a value it must contain. */
  field?: string;
  fieldValue?: string;
  from?: string;
  to?: string;
  /** Numbers from the business's own country, or from anywhere else. */
  origin?: 'local' | 'international';
  /** Who leads are given to: a team member's id, or "none". */
  assignee?: string;
  ids?: number[];
}

export type Condition = {
  field: string;
  op: string;
  value?: string | number;
  key?: string;
};

export interface Rules {
  match: 'all' | 'any';
  conditions: Condition[];
}

export interface Segment {
  id: number;
  name: string;
  description: string | null;
  rules: Rules;
  count?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Media {
  id: number;
  filename: string;
  mimetype: string;
  size: number;
  kind: 'image' | 'video' | 'audio' | 'document';
  createdAt: string;
}

export interface Template {
  id: number;
  name: string;
  body: string;
  mediaId: number | null;
  variables: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Session {
  id: string;
  name: string;
  status: 'created' | 'initializing' | 'qr_ready' | 'authenticating' | 'ready' | 'disconnected' | 'action_required' | 'failed';
  phone: string | null;
  pushName: string | null;
  connectedAt: string | null;
  lastError?: string | null;
  restriction?: { active?: boolean; kind?: string; expiresAt?: string | null } | null;
  marketingSentToday?: number;
  hold?: { until: string; reason: string } | null;
  /** 'official' = connected through Meta's WhatsApp Cloud API; 'qr' = linked by QR code. */
  channel?: 'qr' | 'official';
  official?: { phoneNumberId: string; wabaId: string; qualityRating: string | null; webhookSeenAt: string | null; checkedAt: string | null };
  templates?: { approved: number; total: number };
}

export interface OfficialSetup {
  webhookUrl: string | null;
  verifyToken: string;
  webhookVerifiedAt: string | null;
  guideVideoUrl: string | null;
  supportContact: string | null;
}

export interface TemplateSlot {
  key: string;
  label: string;
  hint: string;
  /** Link button routed through click tracking: the value is the real destination URL. */
  tracked?: boolean;
  /** The blank's name when the template was made in WA Reach, and what to fill it with by default. */
  name?: string;
  suggested?: string;
}

export interface MetaTemplateButton {
  type: string;
  text: string;
  url?: string;
  phone?: string;
}

export interface MetaTemplate {
  id: number;
  name: string;
  language: string;
  status: string;
  category: string | null;
  supported: boolean;
  reason: string | null;
  headerFormat: string;
  headerText: string | null;
  bodyText: string;
  footerText: string | null;
  buttons: MetaTemplateButton[];
  slots: TemplateSlot[];
  offer: { text: string; hasExpiration: boolean } | null;
  cards: Array<{ headerFormat: string; bodyText: string | null; buttons: MetaTemplateButton[] }>;
  rejectedReason: string | null;
  statusNote: string | null;
  quality: string | null;
  madeHere: boolean;
  canEdit: boolean;
  updatedAt: string | null;
  examples: Record<string, string>;
  exampleMedia: { header: number | null; cards: Array<number | null> } | null;
}

export interface TemplateChoice {
  name: string;
  language: string;
  params: Record<string, string>;
  headerMediaId?: number | null;
  cardMediaIds?: Array<number | null>;
  location?: { latitude: number; longitude: number; name?: string | null; address?: string | null } | null;
  offerExpiresAt?: string | null;
}

export type DraftButton =
  | { type: 'quick_reply'; text: string }
  | { type: 'url'; text: string; url: string; mode: 'static' | 'dynamic' | 'tracked'; example: string }
  | { type: 'phone'; text: string; phone: string }
  | { type: 'copy_code'; example: string };

/** The form a Meta template is made from in WA Reach. */
export interface TemplateDraft {
  name: string;
  language: string;
  category: 'MARKETING' | 'UTILITY';
  format: 'standard' | 'carousel' | 'offer';
  header: { type: 'none' | 'text' | 'image' | 'video' | 'document' | 'location'; text: string; mediaId: number | null };
  body: string;
  footer: string;
  buttons: DraftButton[];
  samples: Record<string, string>;
  offer: { text: string; expires: boolean };
  cardFormat: 'image' | 'video';
  cards: Array<{ mediaId: number | null; body: string; buttons: Array<Exclude<DraftButton, { type: 'copy_code' }>> }>;
}

export interface TemplateProblem {
  level: 'error' | 'warning';
  field: string;
  message: string;
}

export interface GatewayStatus {
  reachable: boolean;
  lastError: string | null;
  checkedAt: string | null;
  webhookUrl: string;
}

export interface Variant {
  key: 'A' | 'B' | 'C';
  body: string;
  mediaId?: number | null;
  weight: number;
  /** Meta-approved template, used when sending from an official number. */
  template?: TemplateChoice | null;
}

export type Audience =
  | { type: 'all'; excludeTagIds: number[] }
  | { type: 'segment'; segmentId: number; excludeTagIds: number[] }
  | { type: 'tags'; tagIds: number[]; excludeTagIds: number[] }
  | { type: 'contacts'; contactIds: number[]; excludeTagIds: number[] };

export interface CampaignOptions {
  perMinute: number;
  respectQuietHours: boolean;
  requireOptIn: boolean;
  appendOptOut: boolean;
  trackLinks: boolean;
  validateNumbers: boolean;
}

export interface CampaignStats {
  total: number;
  queued: number;
  sending: number;
  sent: number;
  delivered: number;
  read: number;
  replied: number;
  clicked: number;
  optedOut: number;
  failed: number;
  skipped: number;
  unknown: number;
}

export type CampaignStatus = 'draft' | 'scheduled' | 'running' | 'paused' | 'completed' | 'cancelled';

export interface Campaign {
  id: number;
  name: string;
  status: CampaignStatus;
  sessionId: string | null;
  audience: Audience;
  variants: Variant[];
  options: CampaignOptions;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  pausedReason: string | null;
  createdAt: string;
  updatedAt: string;
  stats: CampaignStats;
  waitReason?: string | null;
}

export interface CampaignReport {
  campaign: Campaign;
  waitReason: string | null;
  variants: Array<{ key: string; total: number; sent: number; delivered: number; read: number; replied: number; clicked: number; optedOut: number; failed: number }>;
  skipReasons: Array<{ reason: string; label: string; count: number }>;
  failureReasons: Array<{ reason: string; count: number }>;
  timeline: Array<{ hour: string; sent: number; read: number; replied: number }>;
  links: Array<{ code: string; url: string; clicks: number; uniqueClicks: number }>;
  trackingEnabled: boolean;
  estimate: { remaining: number; minutes: number } | null;
}

export interface Step {
  delayMinutes: number;
  body: string;
  mediaId?: number | null;
  /** Meta-approved template, used on official numbers when the 24-hour window is closed. */
  template?: TemplateChoice | null;
}

export type Trigger = { type: 'manual' } | { type: 'tag_added'; tagId: number } | { type: 'opted_in' };

export interface Sequence {
  id: number;
  name: string;
  active: boolean;
  sessionId: string | null;
  trigger: Trigger;
  steps: Step[];
  options: { stopOnReply: boolean; respectQuietHours: boolean; requireOptIn: boolean; appendOptOut: boolean };
  counts: { active: number; completed: number; stopped: number };
  createdAt: string;
  updatedAt: string;
}

export interface AutoReply {
  id: number;
  name: string;
  active: boolean;
  priority: number;
  matchType: 'exact' | 'contains' | 'starts_with' | 'regex' | 'any';
  keywords: string[];
  replyBody: string;
  replyMediaId: number | null;
  actions: { addTagIds: number[]; removeTagIds: number[]; setConsent?: 'opted_in' | 'opted_out' | null; enrollSequenceId?: number | null };
  sessionId: string | null;
  cooldownMinutes: number;
  hitCount: number;
  lastHitAt: string | null;
}

export interface Message {
  id: number;
  contactId: number | null;
  sessionId: string;
  direction: 'in' | 'out';
  type: string;
  body: string | null;
  mediaId: number | null;
  status: string;
  sourceType: string;
  sourceId: number | null;
  createdAt: string;
  /** A photo, video, voice note or document from WhatsApp. */
  file: {
    kind: 'image' | 'video' | 'audio' | 'document';
    sticker: boolean;
    mimetype: string | null;
    name: string | null;
    size: number | null;
    /** Already downloaded to the server. */
    ready: boolean;
    /** WhatsApp no longer has it. */
    missing: boolean;
  } | null;
}

export interface Conversation {
  contactId: number;
  name: string | null;
  phone: string;
  consent: Consent;
  lastMessage: string | null;
  lastDirection: 'in' | 'out';
  lastAt: string;
  unread: number;
  sessionId: string;
  /** False: someone who messaged in and is not in Contacts yet. */
  saved: boolean;
}

export interface Settings {
  businessName: string;
  timezone: string;
  defaultCountry: string;
  defaultSessionId: string | null;
  saveUnknownSenders: boolean;
  countryTags: boolean;
  quietHours: { enabled: boolean; start: string; end: string };
  sending: { sessionMaxPerMinute: number; dailyCapPerSession: number; frequencyCapHours: number; breakerThreshold: number; defaultPerMinute: number };
  compliance: { optOutKeywords: string[]; optInKeywords: string[]; optOutReply: string; optInReply: string; optOutFooter: string };
  attributionWindowHours: number;
  /** Call recordings from team phones are deleted after this many days. */
  callRecordingDays: number;
  /** Share every new lead out round-robin between callers (a lead source that names people still wins). */
  autoAssign: { enabled: boolean; among: 'all' | 'chosen'; userIds: number[] };
  /** Delete Inbox messages (and their files) older than this many days to save space; 0 keeps them. */
  inboxRetentionDays: number;
  /** Custom fields shown as their own columns on the Leads page, for everyone (up to 6). */
  leadColumns: string[];
}

export interface SystemInfo {
  gateway: GatewayStatus;
  /** Only returned to the platform admin. */
  openwaUrl: string | null;
  webhookUrl: string | null;
  publicUrl: string | null;
  trackingEnabled: boolean;
  apiKeyEnabled: boolean;
  demo?: boolean;
  timezone: string;
  pendingReplies: number;
  acceptedMimeTypes: string[];
}

export interface Overview {
  contacts: { total: number; optedIn: number; optedOut: number; unknown: number; valid: number; invalid: number; newLast7Days: number };
  today: { marketingSent: number; totalSent: number; received: number };
  dailyCap: number;
  funnel30d: { sent: number; delivered: number; read: number; replied: number; clicked: number; optedOut: number };
  campaigns: { running: number; scheduled: number; paused: number; completed: number };
  activeDripEnrollments: number;
  unreadConversations: number;
  series: Array<{ date: string; sent: number; delivered: number; read: number; received: number }>;
  gateway: GatewayStatus;
  sessions: Array<{ id: string; name: string; status: string; phone: string | null }>;
}

/** Everything on the dashboard for a range of days; "before" is the same number of days just before. */
export interface DashboardData {
  range: { from: string; to: string; days: number; previous: { from: string; to: string } };
  messages: {
    sent: number;
    delivered: number;
    read: number;
    failed: number;
    received: number;
    before: { sent: number; received: number };
    optedIn: number;
    optedOut: number;
    senders: { inbox: number; autoReply: number; phone: number; marketing: number; other: number };
    series: Array<{ date: string; sent: number; delivered: number; read: number; received: number }>;
  };
  contacts: { total: number; onWhatsApp: number; notOnWhatsApp: number; unchecked: number; added: number; addedBefore: number };
  chats: { conversations: number; waiting: number; unread: number };
  today: { marketingSent: number; dailyCap: number };
  leads: {
    total: number;
    before: number;
    byStage: Record<LeadStage, number>;
    funnel: Array<{ key: string; label: string; count: number }>;
    channels: Array<{ key: string; name: string; leads: number } & Record<LeadStage, number>>;
    unassigned: number;
    unassignedUntouched: number;
  };
  calls: { tracking: boolean; calls: number; answered: number; talkSeconds: number };
  team: Array<{
    userId: number;
    name: string | null;
    email: string;
    role: 'owner' | 'member' | 'caller';
    leads: number;
    calls: number;
    answered: number;
    talkSeconds: number;
    remarksWithoutCall: number;
    /** off: not in the call app. none: no phone connected. Otherwise the phone's health. */
    callApp: 'off' | 'none' | CallDevice['health'];
    /** The calling service their calls come from (Superfone, ...), when they call through one. */
    service: string | null;
  }>;
  setup: {
    sessions: Array<{ id: string; name: string; status: string }>;
    autoAssign: boolean;
    callApp: { callers: number; connected: number };
    phonesNeedingHelp: number;
  };
  gateway: GatewayStatus;
}

// ---------------------------------------------------------------- platform (SaaS)

export type Access = 'active' | 'grace' | 'expired' | 'suspended';

export interface TenantInfo {
  id: string;
  name: string;
  status: 'active' | 'suspended';
  access: Access;
  planName: string;
  priceMonthly: number;
  paidUntil: string;
  daysLeft: number;
  maxNumbers: number;
  contactName: string | null;
  contactPhone: string | null;
  notes: string | null;
  apiKeyPrefix: string | null;
  createdAt: string;
}

export type UserRole = 'platform_admin' | 'owner' | 'member' | 'caller';

export interface PlatformUser {
  id: number;
  email: string;
  name: string | null;
  /** owner: the business's admin. member: everything but billing and team. caller: the Leads page only. */
  role: UserRole;
  tenantId: string | null;
  disabled: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  /** Which leads a caller sees: only those given to them, all, or only those with one tag. */
  leadScope: 'assigned' | 'all' | 'tag';
  /** With leadScope 'tag': the tag id whose leads this caller sees. */
  leadTag: number | null;
  /** May sign in on the WA Reach Calls phone app (the admin always may). */
  callApp: boolean;
}

/** Someone who can sign in to the business, and so can be given leads. */
export interface TeamMember {
  id: number;
  name: string | null;
  email: string;
  role: 'owner' | 'member' | 'caller';
  /** May sign in on the WA Reach Calls phone app. */
  callApp: boolean;
}

export const ROLE_LABEL: Record<UserRole, string> = { platform_admin: 'Platform admin', owner: 'Admin', member: 'Team member', caller: 'Caller' };

export interface Brand {
  brandName: string;
  supportContact: string;
  currencySymbol: string;
}

export interface Me {
  authenticated: boolean;
  brand: Brand;
  user?: PlatformUser;
  tenant?: TenantInfo | null;
  impersonating?: boolean;
}

export interface Payment {
  id: number;
  tenantId: string;
  tenantName: string;
  amount: number;
  months: number;
  method: string;
  reference: string | null;
  note: string | null;
  periodStart: string;
  periodEnd: string;
  recordedBy: string | null;
  paidAt: string;
}

export interface TenantStats {
  numbers: number;
  contacts: number;
  sentThisMonth: number;
  campaigns: number;
}

export interface PlatformSettings {
  brandName: string;
  supportContact: string;
  currencySymbol: string;
  defaultPrice: number;
  defaultMaxNumbers: number;
  trialDays: number;
  graceDays: number;
  defaultDailyCap: number;
  defaultPerMinuteCap: number;
  metaGuideVideoUrl: string;
  alertPhone: string;
  alertTenantId: string;
}

export interface HealthIssue {
  key: string;
  severity: 'critical' | 'warning';
  title: string;
  detail: string;
  business: { id: string; name: string } | null;
  notify: boolean;
}

export interface HealthReport {
  issues: HealthIssue[];
  backup: { lastRunAt: string | null; lastOkAt: string | null; lastError: string | null; lastFile: string | null } | null;
}

// ---------------------------------------------------------------- calls from team phones

export type CallDirection = 'outgoing' | 'incoming' | 'missed' | 'rejected';

export interface CallRecord {
  id: number;
  userId: number;
  contactId: number | null;
  contactName: string | null;
  phone: string;
  direction: CallDirection;
  startedAt: string;
  /** Seconds talked; 0 when nobody answered. */
  duration: number;
  answered: boolean;
  recording: 'pending' | 'saved' | 'none' | 'deleted';
  recordingMime: string | null;
  /** The phone's name, or the calling service's ("Superfone"). */
  device: string;
  source: 'phone' | 'service';
}

export interface CallDevice {
  id: number;
  userId: number;
  name: string;
  appVersion: string | null;
  recordings: 'allowed' | 'denied' | null;
  callHistory: 'allowed' | 'denied' | null;
  /** 'restricted': Android may stop the app in the background, so calls can arrive late. */
  background: 'allowed' | 'restricted' | null;
  connectedAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  /** working: sending. quiet: nothing for 2+ hours. stopped: nothing for a day. no_call_access: call history access off. */
  health: 'working' | 'quiet' | 'stopped' | 'no_call_access';
  /** Why the app last closed unexpectedly, as the phone reported it. */
  problem: { message: string; at: string } | null;
  /** Newest call recording the phone's dialer saved (folder, when); 'none' when recording looks off; null before the phone says. */
  dialerRecordings: { folder: string; at: string } | 'none' | null;
  /** What the phone found when it last looked for a call's recording, in its words. */
  recordingCheck: { text: string; at: string } | null;
  /** The phone's default Phone app (package name). */
  dialer: string | null;
}

export interface LeadCalls {
  calls: number;
  answered: number;
  talkSeconds: number;
  last: { at: string; duration: number; direction: CallDirection; userId: number } | null;
  /** The lead has a remark but no call was recorded before it. */
  remarkWithoutCall: boolean;
}

export interface CallsSummary {
  /** False until the business connects its first phone. */
  tracking: boolean;
  leads: Record<string, LeadCalls>;
}

export interface CallsReportRow {
  userId: number;
  calls: number;
  outgoing: number;
  answered: number;
  talkSeconds: number;
  leadsCalled: number;
  recorded: number;
  remarksWithoutCall: number;
}

export interface CallsReport {
  tracking: boolean;
  people: CallsReportRow[];
  devices: CallDevice[];
  /** People whose calls come from a calling service, and when their last one was. */
  services: Array<{ userId: number; name: string; lastCallAt: string }>;
}

export type CallProvider = 'superfone' | 'generic';

/** Which field of an "Other service" delivery is which (dotted paths). */
export interface CallMapping {
  customer: string;
  staff?: string | null;
  staffName?: string | null;
  startedAt?: string | null;
  duration?: string | null;
  direction?: { path: string; incoming: string } | null;
  answered?: { path: string; values: string } | null;
  recording?: string | null;
  callId?: string | null;
}

export interface CallServiceStaff {
  id: number;
  key: string;
  name: string | null;
  phone: string | null;
  userId: number | null;
  ignored: boolean;
  calls: number;
  lastSeenAt: string;
  waiting: number;
  leftTeam: boolean;
}

export interface CallService {
  id: number;
  provider: CallProvider;
  name: string;
  active: boolean;
  requireHeader: boolean;
  url: string | null;
  header: { name: 'Authorization'; value: string };
  createdAt: string;
  lastEventAt: string | null;
  lastCallAt: string | null;
  calls7d: number;
  waiting: number;
  staff: CallServiceStaff[];
  mapping: CallMapping | null;
  sample: Array<{ path: string; value: string }> | null;
  guess: Partial<CallMapping> | null;
}

export interface CallServiceEvent {
  id: number;
  at: string;
  kind: 'call' | 'recording' | 'download' | 'other';
  status: 'saved' | 'updated' | 'duplicate' | 'not_lead' | 'waiting_staff' | 'ignored' | 'unreadable' | 'sample' | 'download' | 'failed' | 'done';
  detail: string | null;
  contactId: number | null;
  contactName: string | null;
  staffName: string | null;
  callId: number | null;
  direction: CallDirection | null;
  duration: number | null;
}

export interface CallApp {
  url: string | null;
  version: string;
  /** Phones the signed-in person has connected. */
  myPhones: number;
}
