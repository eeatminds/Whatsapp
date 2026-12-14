import { z } from 'zod';
import type { Core } from '../context.js';
import { nowIso, parseJson } from '../db/database.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { randomToken, safeEqual } from '../lib/crypto.js';
import { SecretBox } from '../lib/secret-box.js';
import { chatIdFor, phoneFromChatId } from '../lib/phone.js';
import { MetaError, type MetaTemplate, type MetaTemplateComponent } from '../meta/client.js';
import { buildTemplateComponents, describeTemplate, type TemplateShape } from '../meta/templates.js';
import {
  TEMPLATE_LANGUAGES,
  blankLabel,
  buildDraft,
  checkDraft,
  draftFromTemplate,
  draftSchema,
  suggestedValue,
  type Problem,
  type TemplateDraft,
} from '../meta/template-builder.js';
import type { OpenWASession } from '../openwa/client.js';
import type { MediaService } from './media.js';
import type { OutgoingContent, SentMessage } from './sender.js';

/**
 * WhatsApp numbers a business connects through Meta's official Cloud API, with its own Meta app.
 *
 * Each number is exposed to the rest of the app as a "session" whose id starts with "official-",
 * so campaigns, drips, auto-replies and the inbox work the same as with QR-linked numbers. The
 * differences WhatsApp imposes are enforced here:
 *   - conversations can only be started with a Meta-approved template (campaigns pick one);
 *   - free-form text and media only go out within 24 hours of the customer's last message.
 *
 * Access tokens and app secrets are encrypted at rest and never returned to the browser.
 */

export const OFFICIAL_PREFIX = 'official-';
const WINDOW_MS = 24 * 3_600_000;
/** Stop free-form sends a few minutes early so a message sent at 23:59 isn't refused by Meta. */
const WINDOW_MARGIN_MS = 5 * 60_000;
/** Meta keeps uploaded media for 30 days. */
const MEDIA_REUSE_MS = 25 * 86_400_000;
const VERIFY_TOKEN_KEY = 'meta_verify_token';
const VERIFIED_AT_KEY = 'meta_webhook_verified_at';

export const WINDOW_CLOSED_MESSAGE =
  "The 24-hour reply window is closed: this customer hasn't messaged your official number in the last 24 hours. WhatsApp only allows Meta-approved templates now, so send a campaign with a template, or wait for them to message you.";

/** Formats the Cloud API accepts (it takes JPEG/PNG images only, and no CSV or ZIP files). */
const META_MEDIA: Record<string, 'image' | 'video' | 'audio' | 'document'> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'video/mp4': 'video',
  'video/3gpp': 'video',
  'audio/mpeg': 'audio',
  'audio/ogg': 'audio',
  'audio/aac': 'audio',
  'audio/mp4': 'audio',
  'application/pdf': 'document',
  'application/msword': 'document',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'document',
  'application/vnd.ms-excel': 'document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'document',
  'application/vnd.ms-powerpoint': 'document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'document',
  'text/plain': 'document',
};

const metaId = (label: string) => z.string().trim().regex(/^\d{5,25}$/, `${label} is a long number (digits only)`);
const accessToken = z
  .string()
  .trim()
  .min(40, 'That access token looks too short. Copy the whole token')
  .max(2048)
  .regex(/^[A-Za-z0-9_\-.|]+$/, 'Paste the access token exactly, without spaces or quotes');
const appSecret = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{16,128}$/, 'The app secret is a 32-character code from App settings → Basic in your Meta app');
const displayName = z.string().trim().min(2, 'Give the number a short name').max(40);

export const officialInputSchema = z.object({
  name: displayName,
  phoneNumberId: metaId('Phone number ID'),
  wabaId: metaId('WhatsApp Business Account ID'),
  accessToken,
  appSecret,
});

export const officialUpdateSchema = z
  .object({ name: displayName.optional(), accessToken: accessToken.optional(), appSecret: appSecret.optional() })
  .refine(v => v.name !== undefined || v.accessToken !== undefined || v.appSecret !== undefined, 'Nothing to update');

export const templateChoiceSchema = z.object({
  name: z.string().trim().min(1).max(512),
  language: z.string().trim().min(2).max(15),
  /** Slot key → text with {{variables}}, e.g. { "body:1": "{{first_name|there}}" }. */
  params: z.record(z.string().max(80), z.string().max(1000)).default({}),
  headerMediaId: z.coerce.number().int().positive().nullish(),
  /** Carousel templates: a photo or video for each card, in order. */
  cardMediaIds: z.array(z.coerce.number().int().positive().nullable()).max(10).default([]),
  /** Templates with a map header: the place to show. */
  location: z
    .object({
      latitude: z.coerce.number().min(-90).max(90),
      longitude: z.coerce.number().min(-180).max(180),
      name: z.string().trim().max(100).nullish(),
      address: z.string().trim().max(200).nullish(),
    })
    .nullish(),
  /** Limited-time offers with a countdown: when the offer ends. */
  offerExpiresAt: z.string().datetime({ offset: true }).nullish(),
});
export type TemplateChoice = z.infer<typeof templateChoiceSchema>;

interface OfficialRow {
  id: string;
  name: string;
  phone_number_id: string;
  waba_id: string;
  display_phone: string | null;
  verified_name: string | null;
  quality_rating: string | null;
  access_token: string;
  app_secret: string;
  status: 'ready' | 'failed';
  last_error: string | null;
  webhook_seen_at: string | null;
  checked_at: string | null;
  created_at: string;
  updated_at: string;
}

interface TemplateRow {
  id: number;
  waba_id: string;
  meta_id: string | null;
  name: string;
  language: string;
  status: string;
  category: string | null;
  components: string;
  synced_at: string;
  draft: string | null;
  labels: string;
  rejected_reason: string | null;
  status_note: string | null;
  quality: string | null;
  updated_at: string | null;
  example_media: string | null;
}

type ExampleMedia = { header: number | null; cards: Array<number | null> };

/** Downloading examples is spread over syncs, so one sync of a big template list stays quick. */
const EXAMPLES_PER_SYNC = 10;
const EXAMPLE_EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'video/mp4': '.mp4', 'application/pdf': '.pdf' };

/** The file type from its first bytes, for when Meta's servers send a generic content type. */
function sniffMimetype(data: Buffer, given: string): string {
  if (EXAMPLE_EXT[given]) return given;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (data.subarray(4, 8).toString('latin1') === 'ftyp') return 'video/mp4';
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return given;
}

/** The example links of a template's media header and of each carousel card, as Meta lists them. */
function exampleLinks(components: MetaTemplateComponent[]): { header: string | null; cards: Array<string | null> } {
  const link = (parts: MetaTemplateComponent[] | undefined) => {
    const header = parts?.find(c => c.type?.toUpperCase() === 'HEADER');
    if (!header || !['IMAGE', 'VIDEO', 'DOCUMENT'].includes(String(header.format ?? '').toUpperCase())) return null;
    const handles = (header.example as { header_handle?: unknown } | undefined)?.header_handle;
    const first = Array.isArray(handles) ? handles[0] : null;
    return typeof first === 'string' && first.startsWith('https://') ? first : null;
  };
  const carousel = components.find(c => c.type?.toUpperCase() === 'CAROUSEL');
  return { header: link(components), cards: (carousel?.cards ?? []).map(card => link(card.components)) };
}

/** A template status change from Meta's message_template_status_update webhook. */
export interface TemplateStatusEvent {
  event?: string;
  message_template_id?: number | string;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string | null;
  rejection_info?: { reason?: string; recommendation?: string };
  other_info?: { title?: string; description?: string };
}

/** Statuses a template can be edited in (Meta's rule), plus drafts kept in WA Reach. */
const EDITABLE = new Set(['DRAFT', 'APPROVED', 'REJECTED', 'PAUSED']);
const REVIEWING = new Set(['PENDING', 'IN_APPEAL']);

export interface OfficialInfo {
  phoneNumberId: string;
  wabaId: string;
  qualityRating: string | null;
  webhookSeenAt: string | null;
  checkedAt: string | null;
}

export type OfficialSession = OpenWASession & { channel: 'official'; official: OfficialInfo };

export interface OfficialTemplate extends TemplateShape {
  /** WA Reach's id for the template (for editing). */
  id: number;
  name: string;
  language: string;
  status: string;
  category: string | null;
  /** Why Meta rejected it (e.g. INVALID_FORMAT), and Meta's explanation or advice. */
  rejectedReason: string | null;
  statusNote: string | null;
  /** Meta's quality rating once sent: GREEN, YELLOW, RED or UNKNOWN. */
  quality: string | null;
  /** Made (or last edited) in WA Reach. */
  madeHere: boolean;
  canEdit: boolean;
  updatedAt: string | null;
  /** Example value of each blank (slot key → text), for previews. */
  examples: Record<string, string>;
  /** Example image or video of the header and of each card, when made in WA Reach. */
  exampleMedia: { header: number | null; cards: Array<number | null> } | null;
}

function digitsOnly(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits || null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class OfficialNumbersService {
  private readonly box: SecretBox;

  constructor(
    private readonly core: Core,
    private readonly media: MediaService,
  ) {
    this.box = new SecretBox(core.config.appSecret);
  }

  private now(): string {
    return nowIso(this.core.clock());
  }

  // ---------------------------------------------------------------- lookup

  isOfficial(id: string | null | undefined): boolean {
    return !!id && id.startsWith(OFFICIAL_PREFIX) && !!this.core.db.get('SELECT 1 FROM official_numbers WHERE id = ?', id);
  }

  private row(id: string): OfficialRow {
    const row = id.startsWith(OFFICIAL_PREFIX) ? this.core.db.get<OfficialRow>('SELECT * FROM official_numbers WHERE id = ?', id) : undefined;
    if (!row) throw notFound('Official WhatsApp number');
    return row;
  }

  byPhoneNumberId(phoneNumberId: string): OfficialRow | undefined {
    return this.core.db.get<OfficialRow>('SELECT * FROM official_numbers WHERE phone_number_id = ?', phoneNumberId);
  }

  count(): number {
    return this.core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM official_numbers')?.n ?? 0;
  }

  private toSession(row: OfficialRow): OfficialSession {
    return {
      id: row.id,
      name: row.name,
      status: row.status === 'ready' ? 'ready' : 'failed',
      phone: digitsOnly(row.display_phone),
      pushName: row.verified_name,
      connectedAt: row.created_at,
      lastError: row.last_error,
      createdAt: row.created_at,
      channel: 'official',
      official: {
        phoneNumberId: row.phone_number_id,
        wabaId: row.waba_id,
        qualityRating: row.quality_rating,
        webhookSeenAt: row.webhook_seen_at,
        checkedAt: row.checked_at,
      },
    };
  }

  sessions(): OfficialSession[] {
    return this.core.db.all<OfficialRow>('SELECT * FROM official_numbers ORDER BY created_at, id').map(r => this.toSession(r));
  }

  session(id: string): OfficialSession {
    return this.toSession(this.row(id));
  }

  templateCounts(): Map<string, { approved: number; total: number }> {
    const counts = new Map<string, { approved: number; total: number }>();
    for (const r of this.core.db.all<{ waba_id: string; approved: number; total: number }>(
      "SELECT waba_id, SUM(status = 'APPROVED') AS approved, COUNT(*) AS total FROM official_templates GROUP BY waba_id",
    )) {
      counts.set(r.waba_id, { approved: Number(r.approved), total: Number(r.total) });
    }
    return counts;
  }

  // ---------------------------------------------------------------- credentials

  private token(row: OfficialRow): string {
    try {
      return this.box.open(row.access_token, `${row.id}:token`);
    } catch {
      this.markFailed(row.id, "The saved access token can't be read (the server's secret key changed). Update the access token and app secret.");
      throw new MetaError(401, 'The saved access token for this number cannot be read. Update it on the WhatsApp numbers page.', 190);
    }
  }

  /** App secrets of every connected number, used to check Meta's webhook signatures. */
  appSecrets(): string[] {
    const secrets = new Set<string>();
    for (const row of this.core.db.all<OfficialRow>('SELECT id, app_secret FROM official_numbers')) {
      try {
        secrets.add(this.box.open(row.app_secret, `${row.id}:secret`));
      } catch {
        // Unreadable after an APP_SECRET change; the number shows an error until it is updated.
      }
    }
    return [...secrets];
  }

  private markFailed(id: string, error: string): void {
    this.core.db.run("UPDATE official_numbers SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?", error.slice(0, 500), this.now(), id);
  }

  /** Account-level failures (bad token, payment problem) take the number offline until fixed. */
  private async guard<T>(row: OfficialRow, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof MetaError && error.kind === 'auth') this.markFailed(row.id, error.message);
      throw error;
    }
  }

  private async verify(token: string, phoneNumberId: string, wabaId: string) {
    let info;
    try {
      info = await this.core.meta.phoneNumber(token, phoneNumberId);
    } catch (error) {
      throw badRequest(`Meta did not accept this Phone number ID with this access token: ${messageOf(error)}`);
    }
    try {
      // Subscribing our app to the account is what makes Meta send its webhooks (replies, receipts).
      await this.core.meta.subscribeApp(token, wabaId);
    } catch (error) {
      throw badRequest(
        `The number was found, but the WhatsApp Business Account ID was not accepted: ${messageOf(error)}. Check the ID, and that the token has the whatsapp_business_management permission.`,
      );
    }
    return info;
  }

  // ---------------------------------------------------------------- lifecycle

  async add(input: unknown): Promise<OfficialSession> {
    const data = officialInputSchema.parse(input);
    const id = `${OFFICIAL_PREFIX}${data.phoneNumberId}`;
    if (this.byPhoneNumberId(data.phoneNumberId)) throw conflict('This number is already connected');
    const info = await this.verify(data.accessToken, data.phoneNumberId, data.wabaId);
    const now = this.now();
    this.core.db.run(
      `INSERT INTO official_numbers (id, name, phone_number_id, waba_id, display_phone, verified_name, quality_rating, access_token, app_secret,
                                     status, checked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?, ?)`,
      id,
      data.name,
      data.phoneNumberId,
      data.wabaId,
      info.display_phone_number ?? null,
      info.verified_name ?? null,
      info.quality_rating ?? null,
      this.box.seal(data.accessToken, `${id}:token`),
      this.box.seal(data.appSecret, `${id}:secret`),
      now,
      now,
      now,
    );
    try {
      await this.syncTemplates(id);
    } catch (error) {
      this.core.db.run('UPDATE official_numbers SET last_error = ? WHERE id = ?', `Connected, but templates could not be loaded: ${messageOf(error)}`.slice(0, 500), id);
    }
    this.core.log.info(`Official WhatsApp number ${id} connected`);
    return this.session(id);
  }

  async update(id: string, input: unknown): Promise<OfficialSession> {
    const row = this.row(id);
    const data = officialUpdateSchema.parse(input);
    const now = this.now();
    if (data.accessToken) {
      const info = await this.verify(data.accessToken, row.phone_number_id, row.waba_id);
      this.core.db.run(
        `UPDATE official_numbers SET access_token = ?, display_phone = ?, verified_name = ?, quality_rating = ?, status = 'ready', last_error = NULL,
                checked_at = ?, updated_at = ? WHERE id = ?`,
        this.box.seal(data.accessToken, `${id}:token`),
        info.display_phone_number ?? row.display_phone,
        info.verified_name ?? row.verified_name,
        info.quality_rating ?? row.quality_rating,
        now,
        now,
        id,
      );
    }
    if (data.appSecret) this.core.db.run('UPDATE official_numbers SET app_secret = ?, updated_at = ? WHERE id = ?', this.box.seal(data.appSecret, `${id}:secret`), now, id);
    if (data.name) this.core.db.run('UPDATE official_numbers SET name = ?, updated_at = ? WHERE id = ?', data.name, now, id);
    return this.session(id);
  }

  /** Re-check the token and number with Meta; also clears a failure once the business fixed it. */
  async check(id: string): Promise<OfficialSession> {
    const row = this.row(id);
    const now = this.now();
    try {
      const info = await this.verify(this.token(row), row.phone_number_id, row.waba_id);
      this.core.db.run(
        `UPDATE official_numbers SET display_phone = ?, verified_name = ?, quality_rating = ?, status = 'ready', last_error = NULL, checked_at = ?, updated_at = ?
          WHERE id = ?`,
        info.display_phone_number ?? row.display_phone,
        info.verified_name ?? row.verified_name,
        info.quality_rating ?? row.quality_rating,
        now,
        now,
        id,
      );
    } catch (error) {
      this.markFailed(id, messageOf(error));
      this.core.db.run('UPDATE official_numbers SET checked_at = ? WHERE id = ?', now, id);
    }
    return this.session(id);
  }

  remove(id: string): void {
    const row = this.row(id);
    this.core.db.tx(() => {
      this.core.db.run('DELETE FROM official_numbers WHERE id = ?', id);
      if (!this.core.db.get('SELECT 1 FROM official_numbers WHERE waba_id = ?', row.waba_id)) {
        this.core.db.run('DELETE FROM official_templates WHERE waba_id = ?', row.waba_id);
      }
    });
  }

  // ---------------------------------------------------------------- webhook setup

  verifyToken(): string {
    const stored = this.core.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', VERIFY_TOKEN_KEY)?.value;
    if (stored) return stored;
    const token = randomToken(32);
    this.core.db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', VERIFY_TOKEN_KEY, token);
    return this.core.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', VERIFY_TOKEN_KEY)!.value;
  }

  /** Meta's subscription handshake: echo the challenge only when the verify token matches. */
  acceptVerification(mode: unknown, token: unknown): boolean {
    if (mode !== 'subscribe' || typeof token !== 'string' || !safeEqual(token, this.verifyToken())) return false;
    this.core.db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      VERIFIED_AT_KEY,
      this.now(),
    );
    return true;
  }

  setup(): { webhookUrl: string | null; verifyToken: string; webhookVerifiedAt: string | null } {
    return {
      webhookUrl: this.core.config.metaWebhookUrl,
      verifyToken: this.verifyToken(),
      webhookVerifiedAt: this.core.db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', VERIFIED_AT_KEY)?.value ?? null,
    };
  }

  markWebhookSeen(id: string): void {
    this.core.db.run('UPDATE official_numbers SET webhook_seen_at = ? WHERE id = ?', this.now(), id);
  }

  // ---------------------------------------------------------------- templates

  async syncTemplates(id: string): Promise<OfficialTemplate[]> {
    const row = this.row(id);
    const templates: MetaTemplate[] = await this.guard(row, async () => this.core.meta.templates(this.token(row), row.waba_id));
    const now = this.now();
    this.core.db.tx(() => {
      for (const t of templates) {
        if (!t?.name || !t.language) continue;
        const status = (t.status ?? 'UNKNOWN').toUpperCase();
        const rejected = status === 'REJECTED' && t.rejected_reason && t.rejected_reason !== 'NONE' ? t.rejected_reason : null;
        this.core.db.run(
          `INSERT INTO official_templates (waba_id, meta_id, name, language, status, category, components, synced_at, rejected_reason, quality)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (waba_id, name, language) DO UPDATE SET meta_id = excluded.meta_id, status = excluded.status,
             category = excluded.category, components = excluded.components, synced_at = excluded.synced_at,
             rejected_reason = CASE WHEN excluded.status = 'REJECTED' THEN COALESCE(excluded.rejected_reason, official_templates.rejected_reason) END,
             status_note = CASE WHEN excluded.status IN ('REJECTED', 'PAUSED', 'DISABLED') THEN official_templates.status_note END,
             quality = excluded.quality`,
          row.waba_id,
          t.id ?? null,
          t.name,
          t.language,
          status,
          t.category ?? null,
          JSON.stringify(t.components ?? []),
          now,
          rejected,
          t.quality_score?.score ?? null,
        );
      }
      // Anything Meta no longer lists was deleted there (drafts only exist here).
      this.core.db.run("DELETE FROM official_templates WHERE waba_id = ? AND synced_at <> ? AND status <> 'DRAFT'", row.waba_id, now);
    });
    await this.keepExamples(row);
    return this.templates(id);
  }

  /** Templates waiting for Meta's review are checked again (in case a status webhook is missed). */
  async refreshPending(): Promise<void> {
    const numbers = this.core.db.all<{ id: string }>(
      `SELECT DISTINCT n.id FROM official_numbers n JOIN official_templates t ON t.waba_id = n.waba_id
        WHERE t.status IN ('PENDING', 'IN_APPEAL') AND n.status = 'ready'`,
    );
    for (const { id } of numbers) {
      try {
        await this.syncTemplates(id);
      } catch (error) {
        this.core.log.warn(`Checking template reviews for ${id} failed: ${messageOf(error)}`);
      }
    }
  }

  // ---------------------------------------------------------------- making templates

  /** Languages and what the template form needs to know about this server. */
  templateOptions(): { languages: Array<{ code: string; name: string }>; trackingPrefix: string | null } {
    return { languages: TEMPLATE_LANGUAGES.map(([code, name]) => ({ code, name })), trackingPrefix: this.trackingPrefix() };
  }

  private templateById(row: OfficialRow, templateId: number): TemplateRow {
    const template = this.core.db.get<TemplateRow>('SELECT * FROM official_templates WHERE id = ? AND waba_id = ?', templateId, row.waba_id);
    if (!template) throw notFound('Template');
    return template;
  }

  private mediaFacts = (mediaId: number) => {
    try {
      const media = this.media.get(mediaId);
      return { mimetype: media.mimetype, size: media.size, filename: media.filename };
    } catch {
      return null;
    }
  };

  /** One template with the form to edit it (rebuilt from Meta's copy when it was made elsewhere). */
  template(id: string, templateId: number): { template: OfficialTemplate; draft: TemplateDraft } {
    const row = this.row(id);
    const template = this.templateById(row, templateId);
    const stored = template.draft ? draftSchema.safeParse(parseJson(template.draft, {})) : null;
    const draft =
      stored?.success
        ? stored.data
        : draftFromTemplate(
            { name: template.name, language: template.language, category: template.category, components: parseJson<MetaTemplateComponent[]>(template.components, []) },
            parseJson<Record<string, string>>(template.labels, {}),
            this.trackingPrefix(),
          );
    return { template: this.toTemplate(template), draft };
  }

  /** Check a template form against Meta's rules (as the business types). */
  checkTemplate(id: string, input: unknown, templateId?: number): Problem[] {
    const row = this.row(id);
    const draft = draftSchema.parse((input as { draft?: unknown } | null)?.draft ?? input);
    const problems = checkDraft(draft, { trackingPrefix: this.trackingPrefix(), media: this.mediaFacts });
    const clash = this.core.db.get<{ id: number; status: string }>(
      'SELECT id, status FROM official_templates WHERE waba_id = ? AND name = ? AND language = ? AND id IS NOT ?',
      row.waba_id,
      draft.name,
      draft.language,
      templateId ?? null,
    );
    if (clash && draft.name) {
      problems.unshift({ level: 'error', field: 'name', message: `You already have a template called ${draft.name} in this language. Choose another name, or edit that one` });
    }
    return problems;
  }

  /** Meta needs each example image, video or PDF uploaded first; this returns their handles. */
  private async sampleHandles(row: OfficialRow, token: string, draft: TemplateDraft): Promise<Map<number, string>> {
    const ids = new Set<number>();
    if (['image', 'video', 'document'].includes(draft.header.type) && draft.header.mediaId) ids.add(draft.header.mediaId);
    if (draft.format === 'carousel') for (const card of draft.cards) if (card.mediaId) ids.add(card.mediaId);
    const handles = new Map<number, string>();
    if (ids.size === 0) return handles;
    const appId = await this.core.meta.appId(token);
    for (const mediaId of ids) {
      const media = this.media.get(mediaId);
      const { data } = await this.media.read(mediaId);
      handles.set(mediaId, await this.core.meta.uploadSample(token, appId, { data, mimetype: media.mimetype, filename: media.filename }));
    }
    return handles;
  }

  /**
   * Save a template form: as a draft, or submitted to Meta for review (`submit`). Editing a
   * template Meta already has sends the new version for review; Meta allows that for approved,
   * rejected and paused templates (an approved one once a day, 10 times a month).
   */
  async saveTemplate(id: string, input: unknown, templateId?: number): Promise<OfficialTemplate> {
    const row = this.row(id);
    const body = z.object({ draft: draftSchema, submit: z.boolean().default(false) }).parse(input);
    const draft = body.draft;
    const existing = templateId ? this.templateById(row, templateId) : null;
    if (existing && REVIEWING.has(existing.status)) throw conflict('Meta is reviewing this template. You can change it once the review is done.');
    if (existing && !EDITABLE.has(existing.status)) {
      throw conflict(`This template is ${existing.status.toLowerCase().replace(/_/g, ' ')} in Meta and can't be changed. Copy it into a new template instead.`);
    }
    const inMeta = existing && existing.status !== 'DRAFT' && existing.meta_id;
    if (inMeta) {
      // Meta keeps a template's name and language; an approved one also keeps its category.
      draft.name = existing.name;
      draft.language = existing.language;
      if (existing.status === 'APPROVED' && existing.category) draft.category = existing.category.toUpperCase() === 'UTILITY' ? 'UTILITY' : 'MARKETING';
    }
    const problems = this.checkTemplate(id, draft, existing?.id);
    const now = this.now();
    const prefix = this.trackingPrefix();

    if (!body.submit) {
      if (inMeta) throw badRequest('Changes to a template Meta already has are sent for review: use “Submit for review”');
      if (!draft.name) throw badRequest('Give the template a name');
      const nameProblem = problems.find(p => p.level === 'error' && p.field === 'name');
      if (nameProblem) throw badRequest(nameProblem.message);
      // A draft's preview is built with stand-in example handles.
      const preview = buildDraft(draft, () => 'draft', prefix);
      const values = [draft.name, draft.language, draft.category, JSON.stringify(preview.payload.components), JSON.stringify(draft), JSON.stringify(preview.labels), now];
      if (existing) {
        this.core.db.run(
          'UPDATE official_templates SET name = ?, language = ?, category = ?, components = ?, draft = ?, labels = ?, updated_at = ?, synced_at = ? WHERE id = ?',
          ...values,
          now,
          existing.id,
        );
        return this.toTemplate(this.templateById(row, existing.id));
      }
      const created = this.core.db.run(
        `INSERT INTO official_templates (waba_id, meta_id, name, language, category, components, draft, labels, updated_at, status, synced_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?)`,
        row.waba_id,
        ...values,
        now,
      ).lastInsertRowid;
      return this.toTemplate(this.templateById(row, created));
    }

    const errors = problems.filter(p => p.level === 'error');
    if (errors.length) throw badRequest(errors[0].message, { problems });
    const token = this.token(row);
    return this.guard(row, async () => {
      const handles = await this.sampleHandles(row, token, draft);
      const built = buildDraft(draft, mediaId => handles.get(mediaId)!, prefix);
      let metaId: string;
      let status: string;
      let category: string = draft.category;
      if (inMeta) {
        const changes: Record<string, unknown> = { components: built.payload.components };
        if (existing.status !== 'APPROVED') changes.category = draft.category;
        await this.core.meta.editTemplate(token, existing.meta_id!, changes);
        metaId = existing.meta_id!;
        status = 'PENDING';
        category = existing.status === 'APPROVED' ? (existing.category ?? draft.category) : draft.category;
      } else {
        const created = await this.core.meta.createTemplate(token, row.waba_id, built.payload);
        metaId = created.id;
        status = created.status;
        category = (created.category ?? draft.category).toUpperCase();
      }
      const values = [metaId, draft.name, draft.language, status, category, JSON.stringify(built.payload.components), JSON.stringify(draft), JSON.stringify(built.labels), now, now];
      if (existing) {
        this.core.db.run(
          `UPDATE official_templates SET meta_id = ?, name = ?, language = ?, status = ?, category = ?, components = ?, draft = ?, labels = ?,
                  updated_at = ?, synced_at = ?, rejected_reason = NULL, status_note = NULL WHERE id = ?`,
          ...values,
          existing.id,
        );
        return this.toTemplate(this.templateById(row, existing.id));
      }
      const created = this.core.db.run(
        `INSERT INTO official_templates (waba_id, meta_id, name, language, status, category, components, draft, labels, updated_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.waba_id,
        ...values,
      ).lastInsertRowid;
      return this.toTemplate(this.templateById(row, created));
    });
  }

  /** Delete a draft, or one language of a template in Meta (its name can't be reused for 30 days once approved). */
  async deleteTemplate(id: string, templateId: number): Promise<void> {
    const row = this.row(id);
    const template = this.templateById(row, templateId);
    if (template.status === 'DISABLED') throw conflict("Meta doesn't allow deleting a disabled template");
    if (template.status !== 'DRAFT') {
      const token = this.token(row);
      await this.guard(row, () => this.core.meta.deleteTemplate(token, row.waba_id, template.name, template.meta_id));
    }
    this.core.db.run('DELETE FROM official_templates WHERE id = ?', template.id);
  }

  /** Button URLs starting with this prefix go through our click-tracking redirect. */
  trackingPrefix(): string | null {
    return this.core.config.publicUrl ? `${this.core.config.publicUrl}/r/` : null;
  }

  /** The template's own photo, video or PDF (header and cards) that is still in the media library. */
  private exampleMedia(row: TemplateRow, fromDraft: ExampleMedia | null): ExampleMedia | null {
    const stored = fromDraft ?? parseJson<ExampleMedia | null>(row.example_media, null);
    if (!stored) return null;
    const keep = (id: number | null | undefined) => (id && this.media.exists(id) ? id : null);
    return { header: keep(stored.header), cards: (stored.cards ?? []).map(keep) };
  }

  /**
   * Templates made in Meta's own tools come with the photo (or video, PDF) they were approved with,
   * but only as a link on Meta's servers. A copy goes into the media library once, so campaigns and
   * follow-ups send it by default. Best effort: anything that fails is tried again on the next sync.
   */
  private async keepExamples(row: OfficialRow): Promise<void> {
    const templates = this.core.db.all<TemplateRow>("SELECT * FROM official_templates WHERE waba_id = ? AND draft IS NULL AND status = 'APPROVED'", row.waba_id);
    let budget = EXAMPLES_PER_SYNC;
    for (const template of templates) {
      if (budget <= 0) return;
      const links = exampleLinks(parseJson<MetaTemplateComponent[]>(template.components, []));
      if (!links.header && !links.cards.some(Boolean)) continue;
      const have = this.exampleMedia(template, null) ?? { header: null, cards: [] };
      const next: ExampleMedia = { header: have.header, cards: links.cards.map((_link, i) => have.cards[i] ?? null) };
      const fetchOne = async (url: string | null, current: number | null, label: string): Promise<number | null> => {
        if (current || !url || budget <= 0) return current;
        budget--;
        try {
          const file = await this.core.meta.downloadExample(url);
          const mimetype = sniffMimetype(file.data, file.mimetype);
          const saved = await this.media.upload({ filename: `${label}${EXAMPLE_EXT[mimetype] ?? ''}`, mimetype, base64: file.data.toString('base64') });
          return saved.id;
        } catch {
          return null;
        }
      };
      next.header = await fetchOne(links.header, next.header, `Template ${template.name}`);
      for (const [i, url] of links.cards.entries()) next.cards[i] = await fetchOne(url, next.cards[i], `Template ${template.name} card ${i + 1}`);
      const json = JSON.stringify(next);
      if (json !== template.example_media) this.core.db.run('UPDATE official_templates SET example_media = ? WHERE id = ?', json, template.id);
    }
  }

  /** The choice with the template's own photo, video or PDF filled in wherever none was chosen. */
  private withDefaultMedia(template: OfficialTemplate, choice: TemplateChoice): TemplateChoice {
    const example = template.exampleMedia;
    if (!example) return choice;
    return {
      ...choice,
      headerMediaId: choice.headerMediaId || example.header || null,
      cardMediaIds: template.cards.map((_card, i) => choice.cardMediaIds?.[i] || example.cards[i] || null),
    };
  }

  private toTemplate(row: TemplateRow): OfficialTemplate {
    const shape = describeTemplate(parseJson<MetaTemplateComponent[]>(row.components, []), row.category);
    const prefix = this.trackingPrefix();
    const labels = parseJson<Record<string, string>>(row.labels, {});
    for (const slot of shape.slots) {
      const parts = slot.key.split(':');
      const card = parts[0] === 'card' ? Number(parts[1]) : null;
      const [part, index, kind] = card === null ? parts : parts.slice(2);
      const buttons = card === null ? shape.buttons : (shape.cards[card]?.buttons ?? []);
      const url = part === 'button' && kind === '1' ? buttons[Number(index)]?.url : undefined;
      if (prefix && url && url.startsWith(prefix)) {
        slot.tracked = true;
        slot.hint = 'Where the button should open. Every tap is counted in the campaign report.';
      }
      // Blanks named in WA Reach's template form: a readable label and a sensible default.
      const name = labels[slot.key];
      if (name) {
        slot.name = name;
        slot.label = `${blankLabel(name)}${card === null ? '' : ` (card ${card + 1})`}`;
        slot.suggested = suggestedValue(name);
      }
    }
    const components = parseJson<MetaTemplateComponent[]>(row.components, []);
    const parsed = row.draft ? draftSchema.safeParse(parseJson(row.draft, {})) : null;
    const draft = parsed?.success ? parsed.data : null;
    const examples: Record<string, string> = {};
    if (draft) {
      for (const [key, name] of Object.entries(labels)) examples[key] = draft.samples[name] ?? '';
    } else {
      // Templates made elsewhere carry Meta's own examples.
      const example = (c: MetaTemplateComponent | undefined, key: string) => (c?.example as Record<string, unknown> | undefined)?.[key];
      const list = (value: unknown): unknown[] => (Array.isArray(value) ? (Array.isArray(value[0]) ? (value[0] as unknown[]) : value) : []);
      const find = (parts: MetaTemplateComponent[], type: string) => parts.find(c => c.type?.toUpperCase() === type);
      list(example(find(components, 'HEADER'), 'header_text')).forEach((v, i) => typeof v === 'string' && (examples[`header:${i + 1}`] = v));
      list(example(find(components, 'BODY'), 'body_text')).forEach((v, i) => typeof v === 'string' && (examples[`body:${i + 1}`] = v));
      (find(components, 'CAROUSEL')?.cards ?? []).forEach((card, c) =>
        list(example(find(card.components ?? [], 'BODY'), 'body_text')).forEach((v, i) => typeof v === 'string' && (examples[`card:${c}:body:${i + 1}`] = v)),
      );
    }
    return {
      id: row.id,
      examples,
      exampleMedia: this.exampleMedia(row, draft ? { header: draft.header.mediaId, cards: draft.cards.map(c => c.mediaId) } : null),
      name: row.name,
      language: row.language,
      status: row.status,
      category: row.category,
      rejectedReason: row.rejected_reason,
      statusNote: row.status_note,
      quality: row.quality,
      madeHere: !!row.draft,
      canEdit: EDITABLE.has(row.status),
      updatedAt: row.updated_at ?? row.synced_at,
      ...shape,
    };
  }

  /** Slot keys of a choice's link buttons that go through click tracking. */
  trackedSlots(id: string, choice: Pick<TemplateChoice, 'name' | 'language'>): string[] {
    const template = this.templateRow(this.row(id), choice);
    return template ? this.toTemplate(template).slots.filter(s => s.tracked).map(s => s.key) : [];
  }

  templates(id: string): OfficialTemplate[] {
    const row = this.row(id);
    return this.core.db
      .all<TemplateRow>(
        "SELECT * FROM official_templates WHERE waba_id = ? ORDER BY status = 'APPROVED' DESC, COALESCE(updated_at, synced_at) DESC, name COLLATE NOCASE, language",
        row.waba_id,
      )
      .map(t => this.toTemplate(t));
  }

  /**
   * Meta reports a template review result or a later change (paused, disabled...). Templates are
   * matched by id, else by name and language (the webhook writes "en-US" where the API says "en_US").
   */
  applyTemplateStatus(wabaId: string, value: TemplateStatusEvent): void {
    const event = typeof value?.event === 'string' ? value.event.toUpperCase() : '';
    if (!event) return;
    const byId = value.message_template_id !== undefined && value.message_template_id !== null ? String(value.message_template_id) : null;
    const language = typeof value.message_template_language === 'string' ? value.message_template_language.replace('-', '_') : null;
    const template =
      (byId && this.core.db.get<TemplateRow>('SELECT * FROM official_templates WHERE waba_id = ? AND meta_id = ?', wabaId, byId)) ||
      (typeof value.message_template_name === 'string' && language
        ? this.core.db.get<TemplateRow>('SELECT * FROM official_templates WHERE waba_id = ? AND name = ? AND language = ?', wabaId, value.message_template_name, language)
        : undefined);
    if (!template) return;
    const note = [value.rejection_info?.reason, value.rejection_info?.recommendation, value.other_info?.description]
      .filter((s): s is string => typeof s === 'string' && !!s.trim())
      .join(' ')
      .slice(0, 1000);
    const now = this.now();
    if (event === 'DELETED') {
      this.core.db.run('DELETE FROM official_templates WHERE id = ?', template.id);
      return;
    }
    if (event === 'FLAGGED') {
      this.core.db.run("UPDATE official_templates SET quality = 'RED', status_note = ?, updated_at = ? WHERE id = ?", note || 'Customers reported this template; Meta may pause it.', now, template.id);
      return;
    }
    const status = event === 'REINSTATED' || event === 'UNARCHIVED' ? 'APPROVED' : event;
    if (!['APPROVED', 'REJECTED', 'PENDING', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'ARCHIVED', 'PENDING_DELETION'].includes(status)) {
      if (note) this.core.db.run('UPDATE official_templates SET status_note = ?, updated_at = ? WHERE id = ?', note, now, template.id);
      return;
    }
    const reason = status === 'REJECTED' && typeof value.reason === 'string' && value.reason !== 'NONE' ? value.reason.slice(0, 40) : null;
    this.core.db.run(
      'UPDATE official_templates SET status = ?, rejected_reason = ?, status_note = ?, updated_at = ? WHERE id = ?',
      status,
      reason,
      note || null,
      now,
      template.id,
    );
  }

  private templateRow(row: OfficialRow, choice: Pick<TemplateChoice, 'name' | 'language'>): TemplateRow | undefined {
    return this.core.db.get<TemplateRow>(
      'SELECT * FROM official_templates WHERE waba_id = ? AND name = ? AND language = ?',
      row.waba_id,
      choice.name,
      choice.language,
    );
  }

  /** Why a template choice can't be sent from this number, or null when it can. */
  choiceProblem(id: string, choice: TemplateChoice): string | null {
    const row = this.row(id);
    const template = this.templateRow(row, choice);
    if (!template) return `Template “${choice.name}” (${choice.language}) was not found. Sync templates on the WhatsApp numbers page.`;
    if (template.status !== 'APPROVED') return `Template “${choice.name}” is ${template.status.toLowerCase().replace(/_/g, ' ')} in Meta, not approved yet`;
    const shape = this.toTemplate(template);
    if (!shape.supported) return shape.reason;
    choice = this.withDefaultMedia(shape, choice);
    if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(shape.headerFormat) && !choice.headerMediaId) {
      return `Template “${choice.name}” needs a header ${shape.headerFormat.toLowerCase()}. Choose one.`;
    }
    if (shape.headerFormat === 'LOCATION' && !choice.location) return `Template “${choice.name}” shows a map: choose the location to show`;
    if (shape.offer?.hasExpiration) {
      const ends = choice.offerExpiresAt ? new Date(choice.offerExpiresAt).getTime() : NaN;
      if (!Number.isFinite(ends)) return `Template “${choice.name}” is a limited-time offer: choose when the offer ends`;
      if (ends <= this.core.clock().getTime()) return 'The offer end time has already passed. Choose a later time';
    }
    const missingCard = shape.cards.findIndex((_card, i) => !choice.cardMediaIds?.[i]);
    if (missingCard >= 0) return `Choose a ${shape.cards[missingCard].headerFormat.toLowerCase()} for card ${missingCard + 1} of template “${choice.name}”`;
    const empty = shape.slots.find(slot => !(choice.params[slot.key] ?? '').trim());
    if (empty) return `Fill in ${empty.label} for template “${choice.name}”`;
    const badLink = shape.slots.find(slot => slot.tracked && !/^https?:\/\/\S+$/i.test((choice.params[slot.key] ?? '').trim()));
    if (badLink) return `${badLink.label} must be a full web address starting with https://`;
    return null;
  }

  // ---------------------------------------------------------------- sending

  private recipient(chatId: string): string {
    const phone = phoneFromChatId(chatId);
    if (!phone) throw new MetaError(400, 'This contact has no phone number that WhatsApp can message');
    return phone;
  }

  /** When the customer service window with this chat closes, or null when it is closed. */
  windowOpenUntil(id: string, chatId: string): string | null {
    const phone = phoneFromChatId(chatId);
    if (!phone) return null;
    const last = this.core.db.get<{ at: string | null }>(
      "SELECT MAX(created_at) AS at FROM messages WHERE session_id = ? AND chat_id = ? AND direction = 'in'",
      id,
      chatIdFor(phone),
    )?.at;
    if (!last) return null;
    const closes = new Date(last).getTime() + WINDOW_MS;
    return closes - WINDOW_MARGIN_MS > this.core.clock().getTime() ? nowIso(new Date(closes)) : null;
  }

  private async upload(row: OfficialRow, token: string, mediaId: number): Promise<{ id: string; kind: 'image' | 'video' | 'audio' | 'document'; filename: string }> {
    const media = this.media.get(mediaId);
    const kind = META_MEDIA[media.mimetype];
    if (!kind) {
      throw new MetaError(400, `The official WhatsApp API doesn't accept ${media.filename}. Use a JPG or PNG image, MP4 video, MP3/OGG/AAC audio, or a PDF/Office document.`);
    }
    const cached = this.core.db.get<{ meta_media_id: string; uploaded_at: string }>(
      'SELECT meta_media_id, uploaded_at FROM official_media WHERE number_id = ? AND media_id = ?',
      row.id,
      mediaId,
    );
    if (cached && this.core.clock().getTime() - new Date(cached.uploaded_at).getTime() < MEDIA_REUSE_MS) {
      return { id: cached.meta_media_id, kind, filename: media.filename };
    }
    const { data } = await this.media.read(mediaId);
    const uploaded = await this.core.meta.uploadMedia(token, row.phone_number_id, { data, mimetype: media.mimetype, filename: media.filename });
    this.core.db.run(
      `INSERT INTO official_media (number_id, media_id, meta_media_id, uploaded_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (number_id, media_id) DO UPDATE SET meta_media_id = excluded.meta_media_id, uploaded_at = excluded.uploaded_at`,
      row.id,
      mediaId,
      uploaded,
      this.now(),
    );
    return { id: uploaded, kind, filename: media.filename };
  }

  /** Free-form text or media: only inside the 24-hour customer service window. */
  async send(id: string, chatId: string, content: OutgoingContent): Promise<SentMessage> {
    const row = this.row(id);
    const to = this.recipient(chatId);
    if (!this.windowOpenUntil(id, chatId)) throw new MetaError(400, WINDOW_CLOSED_MESSAGE, 131047);
    const text = content.text.trim();
    if (text.length > 4096) throw new MetaError(400, `Message is ${text.length} characters after personalization; WhatsApp allows 4096`);
    if (!content.mediaId && !text) throw new MetaError(400, 'Message has no text and no media');
    const token = this.token(row);
    return this.guard(row, async () => {
      const sendText = (body: string) =>
        this.core.meta.send(token, row.phone_number_id, { to, type: 'text', text: { body, preview_url: /https?:\/\//i.test(body) } });
      if (!content.mediaId) return { messageId: (await sendText(text)).messageId, type: 'text' };

      const media = await this.upload(row, token, content.mediaId);
      const captionFits = media.kind !== 'audio' && text.length <= 1024;
      const payload: Record<string, string> = { id: media.id };
      if (captionFits && text) payload.caption = text;
      if (media.kind === 'document') payload.filename = media.filename;
      const result = await this.core.meta.send(token, row.phone_number_id, { to, type: media.kind, [media.kind]: payload });
      const sent: SentMessage = { messageId: result.messageId, type: media.kind };
      if (!captionFits && text) {
        // The media already went out; a failure here must not make the caller retry (and resend) it.
        try {
          sent.followUp = { messageId: (await sendText(text)).messageId, text };
        } catch (error) {
          this.core.log.warn(`Follow-up text after media failed for ${to}: ${messageOf(error)}`);
        }
      }
      return sent;
    });
  }

  /**
   * An approved template, which may start a conversation at any time. `value(slotKey)` returns the
   * personalized text for each of the template's variables.
   */
  async sendTemplate(id: string, chatId: string, chosen: TemplateChoice, value: (key: string) => string): Promise<SentMessage & { text: string; mediaId: number | null }> {
    const row = this.row(id);
    const to = this.recipient(chatId);
    const problem = this.choiceProblem(id, chosen);
    // 132001 marks it as a template problem, so a campaign pauses instead of failing every recipient.
    if (problem) throw new MetaError(400, problem, 132001);
    const template = this.toTemplate(this.templateRow(row, chosen)!);
    // No photo chosen: the template's own one goes out.
    const choice = this.withDefaultMedia(template, chosen);
    const token = this.token(row);
    return this.guard(row, async () => {
      let headerMedia: { kind: 'image' | 'video' | 'document'; id: string; filename?: string } | null = null;
      if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(template.headerFormat)) {
        const uploaded = await this.upload(row, token, choice.headerMediaId!);
        if (uploaded.kind !== template.headerFormat.toLowerCase()) {
          throw new MetaError(400, `Template “${choice.name}” needs a header ${template.headerFormat.toLowerCase()}, but the chosen file is ${uploaded.kind === 'image' ? 'an' : 'a'} ${uploaded.kind}`, 132001);
        }
        headerMedia = { kind: uploaded.kind as 'image' | 'video' | 'document', id: uploaded.id, filename: uploaded.filename };
      }
      const cardMedia: Array<{ kind: 'image' | 'video'; id: string }> = [];
      for (const [i, card] of template.cards.entries()) {
        const uploaded = await this.upload(row, token, choice.cardMediaIds?.[i] ?? 0);
        if (uploaded.kind !== card.headerFormat.toLowerCase()) {
          throw new MetaError(400, `Card ${i + 1} of template “${choice.name}” needs ${card.headerFormat === 'VIDEO' ? 'a video' : 'a photo'}`, 132001);
        }
        cardMedia.push({ kind: uploaded.kind as 'image' | 'video', id: uploaded.id });
      }
      const built = buildTemplateComponents(template, value, headerMedia, {
        location: choice.location ?? null,
        offerExpiresAt: choice.offerExpiresAt ? new Date(choice.offerExpiresAt).getTime() : null,
        cardMedia,
      });
      const result = await this.core.meta.send(token, row.phone_number_id, {
        to,
        type: 'template',
        template: { name: template.name, language: { code: template.language }, ...(built.components.length ? { components: built.components } : {}) },
      });
      return { messageId: result.messageId, type: 'template', text: built.text, mediaId: headerMedia ? (choice.headerMediaId ?? null) : null };
    });
  }
}
