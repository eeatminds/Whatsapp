import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Core } from '../context.js';
import type { Services } from '../services/index.js';
import { HttpError, badRequest, notFound } from '../lib/errors.js';
import { callerScope } from '../lib/permissions.js';
import { chatIdFor } from '../lib/phone.js';
import { contactFilterSchema } from '../services/contacts.js';
import { matchesRule, normalizeKeywordText } from '../services/auto-replies.js';
import { ACCEPTED_MIME_TYPES } from '../services/media.js';
import { mediaKind } from '../services/messages.js';
import { CALL_APP_VERSION } from '../services/calls.js';
import { createReadStream } from 'node:fs';

/** Files from WhatsApp shown inside the Inbox; anything else (documents, odd types) is downloaded. */
const INLINE_MEDIA = /^(image\/(jpeg|png|gif|webp)|video\/(mp4|webm|3gpp)|audio\/(ogg|mpeg|mp4|aac|amr|wav|webm|opus))$/;

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
  'application/pdf': 'pdf',
};

/** The file name a download gets: the sender's name for documents, else e.g. "WhatsApp photo 42.jpg". */
function downloadName(name: string | null, type: string, mimetype: string, id: number): string {
  if (name) return name.slice(0, 200);
  const what = type === 'image' ? 'photo' : type === 'voice' || type === 'ptt' ? 'voice message' : type;
  const ext = EXTENSIONS[mimetype];
  return `WhatsApp ${what} ${id}${ext ? `.${ext}` : ''}`;
}

const idParam = z.object({ id: z.coerce.number().int().positive() });
const sessionParam = z.object({ id: z.string().min(1).max(100) });
const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(50),
});

function params<T>(schema: z.ZodType<T>, request: FastifyRequest): T {
  return schema.parse(request.params);
}

function filterFromQuery(query: unknown) {
  return contactFilterSchema.parse(query ?? {});
}

export interface TeamMember {
  id: number;
  name: string | null;
  email: string;
  role: 'owner' | 'member' | 'caller';
  /** May sign in on the WA Reach Calls phone app. */
  callApp: boolean;
}

export interface PlatformInfo {
  /** Setup video the platform admin chose to show beside the official-number guide. */
  metaGuideVideoUrl(): string | null;
  supportContact(): string | null;
  /** People who can sign in to this business (and so can be given leads). */
  team(): TeamMember[];
  /** Where team members download the WA Reach Calls phone app, and its current version. */
  callApp(): { url: string | null; version: string };
}

export async function registerApiRoutes(app: FastifyInstance, core: Core, s: Services, platform?: PlatformInfo): Promise<void> {
  const team = (): TeamMember[] => platform?.team() ?? [];
  /** The business's admin, the platform admin inside the business, or the business's API key. */
  const requireAdmin = (request: FastifyRequest) => {
    const role = request.auth?.user?.role;
    if (role !== 'owner' && role !== 'platform_admin' && request.auth?.via !== 'api_key') throw new HttpError(403, 'Only the business admin can do this');
  };
  /** Leads can only be given to someone who can sign in to this business. */
  const checkTeamMember = (userId: number) => {
    if (!team().some(m => m.id === userId)) throw badRequest('That person is not in your team (Account & billing → Team)');
  };
  const checkAssignTo = (body: unknown) => {
    const ids = (body as { actions?: { assignTo?: unknown } } | null)?.actions?.assignTo;
    if (Array.isArray(ids)) for (const userId of ids) checkTeamMember(Number(userId));
  };
  /** A caller only ever sees and changes the leads their scope allows: their own, all, or one tag's. */
  const scoped = <T extends { assignee?: string; tagId?: number }>(request: FastifyRequest, filter: T): T => {
    const scope = callerScope(request);
    if (!scope || scope.type === 'all') return filter;
    if (scope.type === 'tag') return { ...filter, tagId: scope.tagId, assignee: undefined };
    return { ...filter, assignee: String(scope.userId) };
  };
  /** True when a caller may work this lead (within their scope); also true for anyone who isn't a caller. */
  const callerMayWorkLead = (request: FastifyRequest, contactId: number): boolean => {
    const scope = callerScope(request);
    if (!scope || scope.type === 'all') return true;
    if (!s.contacts.get(contactId).saved) return false;
    if (scope.type === 'tag') return s.contacts.hasTag(contactId, scope.tagId);
    return s.contacts.assigneeOf(contactId) === scope.userId;
  };

  /** Internal addresses and raw gateway errors are for the platform admin only. */
  const gatewayFor = (request: FastifyRequest) => {
    const gateway = s.sessions.gatewayStatus();
    if (request.auth?.user?.role === 'platform_admin') return gateway;
    return { ...gateway, webhookUrl: '', lastError: gateway.lastError ? 'The WhatsApp gateway is not reachable right now. Try again in a few minutes.' : null };
  };

  // ---------------------------------------------------------------- system

  app.get('/system', async request => {
    const settings = s.settings.get();
    const isAdmin = request.auth?.user?.role === 'platform_admin';
    return {
      gateway: gatewayFor(request),
      openwaUrl: isAdmin ? core.config.openwa.url : null,
      webhookUrl: isAdmin ? core.config.webhookUrl : null,
      publicUrl: core.config.publicUrl,
      trackingEnabled: !!core.config.publicUrl,
      apiKeyEnabled: !!core.config.apiKey,
      demo: process.env.WA_REACH_DEMO === '1',
      timezone: settings.timezone,
      pendingReplies: s.outbox.pendingCount(),
      acceptedMimeTypes: ACCEPTED_MIME_TYPES,
    };
  });

  app.post('/system/sync-webhooks', async () => ({ results: await s.sessions.syncWebhooks() }));

  app.get('/overview', async request => {
    const sessions = await s.sessions.list();
    return {
      ...s.analytics.overview(14),
      gateway: gatewayFor(request),
      sessions: sessions.map(session => ({ id: session.id, name: session.name, status: session.status, phone: session.phone })),
    };
  });

  /**
   * Everything on the dashboard for a range of days (default: the last 14, today included): WhatsApp
   * messages, contacts, chats, leads, calls, the team and a set-up check. "Before" numbers are for
   * the same number of days just before. Leads and calls come from their pages' own reports.
   */
  app.get('/dashboard', async request => {
    const range = s.analytics.range(request.query);
    const dates = { from: range.from, to: range.to };
    const leads = s.contacts.leadReport(dates);
    const assignment = s.contacts.leadAssignment(dates);
    const calls = s.calls.report(dates);
    const byPerson = new Map(calls.people.map(p => [p.userId, p]));
    // The healthiest of a person's phones speaks for them.
    const rank = { working: 0, quiet: 1, no_call_access: 2, stopped: 3 } as const;
    const members = team();
    const viaService = new Map<number, string>();
    for (const x of calls.services) if (!viaService.has(x.userId)) viaService.set(x.userId, x.name);
    const teamRows = members
      .filter(m => m.role === 'caller' || assignment.byUser[m.id] || byPerson.has(m.id))
      .map(m => {
        const p = byPerson.get(m.id);
        const phones = calls.devices.filter(d => d.userId === m.id).sort((a, b) => rank[a.health] - rank[b.health]);
        return {
          userId: m.id,
          name: m.name,
          email: m.email,
          role: m.role,
          leads: assignment.byUser[m.id] ?? 0,
          calls: p?.calls ?? 0,
          answered: p?.answered ?? 0,
          talkSeconds: p?.talkSeconds ?? 0,
          remarksWithoutCall: p?.remarksWithoutCall ?? 0,
          callApp: !m.callApp ? ('off' as const) : phones.length ? phones[0].health : ('none' as const),
          /** The calling service their calls come from (Superfone, ...), when they call through one. */
          service: viaService.get(m.id) ?? null,
        };
      })
      .sort((a, b) => Number(b.role === 'caller') - Number(a.role === 'caller') || b.leads - a.leads || b.calls - a.calls);
    const callers = members.filter(m => m.role === 'caller' && m.callApp);
    const sessions = await s.sessions.list();
    const total = (key: 'calls' | 'answered' | 'talkSeconds') => calls.people.reduce((sum, p) => sum + p[key], 0);
    return {
      range,
      ...s.analytics.dashboard(range),
      leads: {
        total: leads.total,
        before: s.contacts.leadReport(range.previous).total,
        byStage: leads.byStage,
        funnel: leads.funnel,
        channels: leads.channels,
        unassigned: assignment.unassigned,
        unassignedUntouched: assignment.unassignedUntouched,
      },
      calls: { tracking: calls.tracking, calls: total('calls'), answered: total('answered'), talkSeconds: total('talkSeconds') },
      team: teamRows,
      setup: {
        sessions: sessions.map(session => ({ id: session.id, name: session.name, status: session.status })),
        autoAssign: s.settings.get().autoAssign.enabled,
        // A caller whose calls come from a calling service needs no phone app.
        callApp: { callers: callers.length, connected: callers.filter(c => calls.devices.some(d => d.userId === c.id) || viaService.has(c.id)).length },
        phonesNeedingHelp: calls.devices.filter(d => d.health === 'stopped' || d.health === 'no_call_access').length,
      },
      gateway: gatewayFor(request),
    };
  });

  // ---------------------------------------------------------------- WhatsApp numbers (OpenWA sessions)

  app.get('/sessions', async request => {
    const sessions = await s.sessions.list(true);
    const tz = s.settings.get().timezone;
    const templates = s.official.templateCounts();
    return {
      gateway: gatewayFor(request),
      defaultSessionId: s.settings.get().defaultSessionId,
      dailyCap: s.settings.get().sending.dailyCapPerSession,
      items: sessions.map(session => ({
        ...session,
        marketingSentToday: s.messages.marketingSentToday(session.id, tz),
        hold: s.dispatcher.sessionBackoff(session.id),
        templates: session.official ? (templates.get(session.official.wabaId) ?? { approved: 0, total: 0 }) : undefined,
      })),
    };
  });

  app.post('/sessions', async request => {
    const { name } = z.object({ name: z.string().trim() }).parse(request.body);
    const session = await s.sessions.create(name);
    if (!s.settings.get().defaultSessionId) s.settings.update({ defaultSessionId: session.id });
    return session;
  });

  app.post('/sessions/:id/start', async request => {
    await s.sessions.start(params(sessionParam, request).id);
    return { ok: true };
  });
  app.post('/sessions/:id/stop', async request => {
    await s.sessions.stop(params(sessionParam, request).id);
    return { ok: true };
  });
  app.post('/sessions/:id/logout', async request => {
    await s.sessions.logout(params(sessionParam, request).id);
    return { ok: true };
  });
  app.delete('/sessions/:id', async request => {
    const { id } = params(sessionParam, request);
    await s.sessions.remove(id);
    if (s.settings.get().defaultSessionId === id) s.settings.update({ defaultSessionId: null });
    return { ok: true };
  });
  app.get('/sessions/:id/qr', async request => s.sessions.qr(params(sessionParam, request).id));
  app.post('/sessions/:id/pairing-code', async request => {
    const { phone } = z.object({ phone: z.string() }).parse(request.body);
    return s.sessions.pairingCode(params(sessionParam, request).id, phone);
  });

  // ---------------------------------------------------------------- official numbers (Meta Cloud API)

  app.get('/official/setup', async () => ({
    ...s.official.setup(),
    guideVideoUrl: platform?.metaGuideVideoUrl() ?? null,
    supportContact: platform?.supportContact() ?? null,
  }));

  app.post('/official/numbers', async (request, reply) => {
    const session = await s.sessions.addOfficial(request.body);
    if (!s.settings.get().defaultSessionId) s.settings.update({ defaultSessionId: session.id });
    s.sessions.invalidate();
    return reply.status(201).send(session);
  });
  app.patch('/official/numbers/:id', async request => s.official.update(params(sessionParam, request).id, request.body));
  app.post('/official/numbers/:id/check', async request => s.official.check(params(sessionParam, request).id));
  app.post('/official/numbers/:id/sync-templates', async request => ({ items: await s.official.syncTemplates(params(sessionParam, request).id) }));
  app.get('/official/numbers/:id/templates', async request => ({ items: s.official.templates(params(sessionParam, request).id) }));

  // Making Meta templates inside WA Reach: drafts, review, edits and status.
  const templateParams = z.object({ id: z.string().min(1).max(100), templateId: z.coerce.number().int().positive() });
  app.get('/official/template-options', async () => s.official.templateOptions());
  app.post('/official/numbers/:id/templates/check', async request => {
    const { id } = params(sessionParam, request);
    const { templateId } = z.object({ templateId: z.coerce.number().int().positive().optional() }).parse(request.query);
    return { problems: s.official.checkTemplate(id, request.body, templateId) };
  });
  app.post('/official/numbers/:id/templates', { bodyLimit: 256 * 1024 }, async (request, reply) =>
    reply.status(201).send(await s.official.saveTemplate(params(sessionParam, request).id, request.body)),
  );
  app.get('/official/numbers/:id/templates/:templateId', async request => {
    const { id, templateId } = templateParams.parse(request.params);
    return s.official.template(id, templateId);
  });
  app.put('/official/numbers/:id/templates/:templateId', { bodyLimit: 256 * 1024 }, async request => {
    const { id, templateId } = templateParams.parse(request.params);
    return s.official.saveTemplate(id, request.body, templateId);
  });
  app.delete('/official/numbers/:id/templates/:templateId', async request => {
    const { id, templateId } = templateParams.parse(request.params);
    await s.official.deleteTemplate(id, templateId);
    return { ok: true };
  });

  // ---------------------------------------------------------------- lead sources (Google Sheets, website forms, Wix...)

  app.get('/lead-sources', async () => ({ items: s.leads.list(), available: !!core.config.leadHookUrl }));
  app.post('/lead-sources', async (request, reply) => {
    checkAssignTo(request.body);
    return reply.status(201).send(s.leads.create(request.body));
  });
  app.get('/lead-sources/:id', async request => {
    const { id } = params(idParam, request);
    return { source: s.leads.get(id), events: s.leads.events(id), columns: s.leads.columnInfo(id) };
  });
  app.patch('/lead-sources/:id', async request => {
    checkAssignTo(request.body);
    return s.leads.update(params(idParam, request).id, request.body);
  });
  app.put('/lead-sources/:id/fields', async request => s.leads.setFields(params(idParam, request).id, request.body));
  app.put('/lead-sources/:id/sheet', async request => s.leads.setSheet(params(idParam, request).id, request.body));

  app.post('/lead-sources/:id/reset-link', async request => s.leads.resetLink(params(idParam, request).id));
  app.delete('/lead-sources/:id', async request => {
    s.leads.delete(params(idParam, request).id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- contacts

  app.get('/contacts', async request => {
    const query = request.query as Record<string, unknown>;
    const { page, pageSize } = pageQuery.parse(query);
    return s.contacts.list(scoped(request, filterFromQuery({ ...query, page: undefined, pageSize: undefined })), page, pageSize);
  });

  app.post('/contacts', async (request, reply) => {
    const result = s.contacts.upsert(request.body);
    return reply.status(result.created ? 201 : 200).send(result);
  });

  app.get('/contacts/attributes', async () => ({ keys: s.contacts.attributeKeys() }));

  // Custom fields across all contacts: rename, move into name/email, delete; rules for new leads.
  app.get('/contacts/fields', async () => ({ fields: s.contacts.fields(), rules: s.contacts.fieldRules() }));
  app.post('/contacts/fields/rename', async request => s.contacts.renameField(request.body));
  app.post('/contacts/fields/move', async request => s.contacts.moveField(request.body));
  app.post('/contacts/fields/delete', async request => s.contacts.deleteField(request.body));
  app.delete('/contacts/fields/rules/:key', async request => {
    s.contacts.removeFieldRule(z.object({ key: z.string() }).parse(request.params).key);
    return { ok: true };
  });

  app.get('/contacts/export.csv', async (request, reply) => {
    const csv = s.contacts.exportCsv(filterFromQuery(request.query));
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="contacts-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(csv);
  });

  app.post('/contacts/import/preview', { bodyLimit: 30 * 1024 * 1024 }, async request => {
    const { csv } = z.object({ csv: z.string().min(1) }).parse(request.body);
    return s.contacts.previewImport(csv);
  });

  app.post('/contacts/import', { bodyLimit: 30 * 1024 * 1024 }, async request => s.contacts.importCsv(request.body));

  app.post('/contacts/bulk', async request => s.contacts.bulk(request.body));

  app.post('/contacts/ids', async request => {
    const { filter } = z.object({ filter: contactFilterSchema }).parse(request.body);
    return { ids: s.contacts.ids(filter) };
  });

  app.get('/contacts/:id', async request => {
    const { id } = params(idParam, request);
    const contact = s.contacts.get(id);
    const campaigns = core.db.all<Record<string, unknown>>(
      `SELECT r.campaign_id AS campaignId, c.name, r.variant, r.status, r.error, r.sent_at AS sentAt, r.read_at AS readAt,
              r.replied_at AS repliedAt, r.clicked_at AS clickedAt
         FROM campaign_recipients r JOIN campaigns c ON c.id = r.campaign_id WHERE r.contact_id = ? ORDER BY r.id DESC LIMIT 50`,
      id,
    );
    return { contact, messages: s.messages.thread(id, 50).messages, campaigns, sequences: s.sequences.contactEnrollments(id) };
  });

  app.patch('/contacts/:id', async request => s.contacts.update(params(idParam, request).id, request.body));
  /** Add someone who messaged in (Inbox only) to Contacts. */
  app.post('/contacts/:id/save', async request => s.contacts.addToContacts(params(idParam, request).id));

  /** Lead stage and the shared call remark; the remark is signed with who wrote it. */
  app.put('/contacts/:id/lead', async request => {
    const user = request.auth?.user;
    const by = user ? (user.name?.trim() || user.email) : 'API';
    const { id } = params(idParam, request);
    // A caller can't tell a lead outside their scope from one that doesn't exist.
    if (!callerMayWorkLead(request, id)) throw notFound('Lead');
    return s.contacts.setLead(id, request.body, by);
  });

  // With the business's extra Leads columns, so callers (who can't read settings) see them too.
  app.get('/leads/report', async request => ({
    ...s.contacts.leadReport(scoped(request, { ...(request.query as Record<string, unknown>) })),
    columns: s.settings.get().leadColumns,
  }));

  /** Who can be given leads: everyone who can sign in to this business. */
  app.get('/team', async () => ({ items: team() }));

  /** Give leads to a team member, or to no one (userId null). */
  app.post('/leads/assign', async request => {
    const { ids, userId } = z
      .object({ ids: z.array(z.coerce.number().int().positive()).min(1).max(5000), userId: z.coerce.number().int().positive().nullable() })
      .parse(request.body);
    if (userId !== null) checkTeamMember(userId);
    return { affected: s.contacts.assign(ids, userId) };
  });

  app.delete('/contacts/:id', async request => {
    s.contacts.delete(params(idParam, request).id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- tags

  app.get('/tags', async () => s.tags.list());
  app.post('/tags', async (request, reply) => reply.status(201).send(s.tags.create(request.body)));
  app.patch('/tags/:id', async request => s.tags.update(params(idParam, request).id, request.body));
  app.delete('/tags/:id', async request => {
    s.tags.delete(params(idParam, request).id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- segments

  app.get('/segments', async () => s.segments.list());
  app.post('/segments', async (request, reply) => reply.status(201).send(s.segments.create(request.body)));
  app.post('/segments/preview', async request => s.segments.preview((request.body as { rules?: unknown })?.rules ?? request.body));
  app.get('/segments/:id', async request => s.segments.get(params(idParam, request).id));
  app.patch('/segments/:id', async request => s.segments.update(params(idParam, request).id, request.body));
  app.delete('/segments/:id', async request => {
    s.segments.delete(params(idParam, request).id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- media

  app.get('/media', async () => s.media.list());
  app.post('/media', { bodyLimit: 45 * 1024 * 1024 }, async (request, reply) => reply.status(201).send(await s.media.upload(request.body)));
  app.get('/media/:id/file', async (request, reply) => {
    const { media, data } = await s.media.read(params(idParam, request).id);
    // Images, video and audio display inline; documents always download, never render in the page.
    const inline = /^(image|video|audio)\//.test(media.mimetype);
    const asciiName = media.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
    return reply
      .header('Content-Type', media.mimetype)
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(media.filename)}`)
      .header('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox")
      .header('Cache-Control', 'private, max-age=86400')
      .send(data);
  });
  app.delete('/media/:id', async request => {
    await s.media.delete(params(idParam, request).id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- templates

  app.get('/templates', async () => s.templates.list());
  app.post('/templates', async (request, reply) => reply.status(201).send(s.templates.create(request.body)));
  app.post('/templates/preview', async request => {
    const { body, contactId } = z.object({ body: z.string().max(5000), contactId: z.coerce.number().int().positive().optional() }).parse(request.body);
    return s.templates.preview(body, contactId);
  });
  app.get('/templates/:id', async request => s.templates.get(params(idParam, request).id));
  app.patch('/templates/:id', async request => s.templates.update(params(idParam, request).id, request.body));
  app.delete('/templates/:id', async request => {
    s.templates.delete(params(idParam, request).id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- campaigns

  app.get('/campaigns', async () =>
    s.campaigns.list().map(c => ({ ...c, waitReason: c.status === 'running' ? s.dispatcher.campaignWaitReason(c.id) : null })),
  );
  app.post('/campaigns', async (request, reply) => reply.status(201).send(s.campaigns.create(request.body)));
  app.post('/campaigns/audience-preview', async request => s.campaigns.audiencePreview(request.body));
  app.get('/campaigns/:id', async request => {
    const campaign = s.campaigns.get(params(idParam, request).id);
    return { ...campaign, waitReason: campaign.status === 'running' ? s.dispatcher.campaignWaitReason(campaign.id) : null };
  });
  app.patch('/campaigns/:id', async request => s.campaigns.update(params(idParam, request).id, request.body));
  app.delete('/campaigns/:id', async request => {
    s.campaigns.delete(params(idParam, request).id);
    return { ok: true };
  });
  app.post('/campaigns/:id/launch', async request => {
    const campaign = s.campaigns.launch(params(idParam, request).id, request.body ?? {});
    // Kick the dispatcher so the first message goes out without waiting for the next tick.
    void s.dispatcher.tick().catch(() => undefined);
    return campaign;
  });
  app.post('/campaigns/:id/pause', async request => s.campaigns.pause(params(idParam, request).id, null));
  app.post('/campaigns/:id/resume', async request => s.campaigns.resume(params(idParam, request).id));
  app.post('/campaigns/:id/cancel', async request => s.campaigns.cancel(params(idParam, request).id));
  app.post('/campaigns/:id/duplicate', async (request, reply) => reply.status(201).send(s.campaigns.duplicate(params(idParam, request).id)));
  app.post('/campaigns/:id/test', async request => s.campaigns.testSend(params(idParam, request).id, request.body));
  app.get('/campaigns/:id/report', async request => {
    const { id } = params(idParam, request);
    const report = s.campaigns.report(id);
    return { ...report, waitReason: report.campaign.status === 'running' ? s.dispatcher.campaignWaitReason(id) : null };
  });
  app.get('/campaigns/:id/recipients', async request => {
    const query = z
      .object({ status: z.string().max(20).optional() })
      .and(pageQuery)
      .parse(request.query);
    return s.campaigns.recipients(params(idParam, request).id, query);
  });
  app.get('/campaigns/:id/recipients.csv', async (request, reply) => {
    const { id } = params(idParam, request);
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="campaign-${id}-recipients.csv"`)
      .send(s.campaigns.recipientsCsv(id));
  });

  // ---------------------------------------------------------------- drip sequences

  app.get('/sequences', async () => s.sequences.list());
  app.post('/sequences', async (request, reply) => reply.status(201).send(s.sequences.create(request.body)));
  app.get('/sequences/:id', async request => s.sequences.get(params(idParam, request).id));
  app.patch('/sequences/:id', async request => s.sequences.update(params(idParam, request).id, request.body));
  app.delete('/sequences/:id', async request => {
    s.sequences.delete(params(idParam, request).id);
    return { ok: true };
  });
  app.post('/sequences/:id/enroll', async request => {
    const { id } = params(idParam, request);
    const body = z
      .object({ contactIds: z.array(z.coerce.number().int().positive()).max(100_000).optional(), filter: contactFilterSchema.optional() })
      .parse(request.body);
    const contactIds = body.contactIds ?? (body.filter ? s.contacts.ids(body.filter) : []);
    if (contactIds.length === 0) throw badRequest('No contacts selected');
    return s.sequences.enroll(id, contactIds, true);
  });
  app.get('/sequences/:id/enrollments', async request => {
    const { page, pageSize } = pageQuery.parse(request.query);
    return s.sequences.enrollments(params(idParam, request).id, page, pageSize);
  });
  app.post('/sequences/enrollments/:id/stop', async request => {
    s.sequences.stopEnrollment(params(idParam, request).id, 'stopped_manually');
    return { ok: true };
  });

  // ---------------------------------------------------------------- auto-replies

  app.get('/auto-replies', async () => s.autoReplies.list());
  app.post('/auto-replies', async (request, reply) => reply.status(201).send(s.autoReplies.create(request.body)));
  app.post('/auto-replies/test', async request => {
    const { text } = z.object({ text: z.string().max(1000) }).parse(request.body);
    const settings = s.settings.get();
    const keyword = normalizeKeywordText(text);
    if (keyword && settings.compliance.optOutKeywords.some(k => normalizeKeywordText(k) === keyword)) return { match: 'opt_out' };
    if (keyword && settings.compliance.optInKeywords.some(k => normalizeKeywordText(k) === keyword)) return { match: 'opt_in' };
    const rule = s.autoReplies.list().find(r => r.active && matchesRule(r, text));
    return rule ? { match: 'rule', rule } : { match: null };
  });
  app.patch('/auto-replies/:id', async request => s.autoReplies.update(params(idParam, request).id, request.body));
  app.delete('/auto-replies/:id', async request => {
    s.autoReplies.delete(params(idParam, request).id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- inbox

  app.get('/inbox', async request => {
    const query = z
      .object({ q: z.string().max(100).optional(), unread: z.enum(['true', 'false']).optional(), view: z.enum(['all', 'unread', 'replied']).optional() })
      .parse(request.query);
    const view = query.view ?? (query.unread === 'true' ? 'unread' : 'all');
    return {
      items: s.messages.conversations({ q: query.q, unreadOnly: view === 'unread', repliedOnly: view === 'replied', limit: 500 }),
      unread: s.messages.unreadCount(),
    };
  });

  // A photo, video, voice note or document from a WhatsApp chat: downloaded once, then kept here.
  // ---------------------------------------------------------------- calls from team phones

  /** Where to get the phone app, its version, and how many phones the signed-in person has connected. */
  app.get('/call-app', async request => {
    const me = request.auth?.user?.id;
    return { ...(platform?.callApp() ?? { url: null, version: CALL_APP_VERSION }), myPhones: me ? s.calls.devices().filter(d => d.userId === me).length : 0 };
  });
  app.get('/call-devices', async () => ({ items: s.calls.devices() }));
  /** Sign a phone out: it stops sending calls until someone signs in on it again. The admin's call. */
  app.delete('/call-devices/:id', async request => {
    requireAdmin(request);
    s.calls.revoke(params(idParam, request).id);
    return { ok: true };
  });
  // ---------------------------------------------------------------- calls from a calling service (virtual numbers)
  // All the admin's: the link and its secret header are credentials, shown only to them.

  app.get('/call-services', async request => {
    requireAdmin(request);
    return { items: s.callServices.list(), available: !!core.config.callHookUrl };
  });
  app.post('/call-services', async request => {
    requireAdmin(request);
    return { service: s.callServices.create(request.body) };
  });
  app.put('/call-services/:id', async request => {
    requireAdmin(request);
    return { service: s.callServices.update(params(idParam, request).id, request.body) };
  });
  app.post('/call-services/:id/reset', async request => {
    requireAdmin(request);
    return { service: s.callServices.resetLink(params(idParam, request).id) };
  });
  app.delete('/call-services/:id', async request => {
    requireAdmin(request);
    s.callServices.remove(params(idParam, request).id);
    return { ok: true };
  });
  app.put('/call-services/:id/staff/:staffId', async request => {
    requireAdmin(request);
    const { id, staffId } = params(z.object({ id: z.coerce.number().int().positive(), staffId: z.coerce.number().int().positive() }), request);
    return s.callServices.setStaff(id, staffId, request.body);
  });
  app.get('/call-services/:id/events', async request => {
    requireAdmin(request);
    return s.callServices.events(params(idParam, request).id);
  });

  app.get('/calls', async request => s.calls.list(request.query));
  app.get('/calls/report', async request => s.calls.report(request.query));

  /** Calls per lead for the Leads page. A caller only gets the leads they can see. */
  app.get('/calls/summary', async request => {
    const { ids } = z.object({ ids: z.string().regex(/^[1-9]\d{0,9}(,[1-9]\d{0,9}){0,199}$/, 'List up to 200 lead ids') }).parse(request.query);
    let list = [...new Set(ids.split(',').map(Number))];
    const scope = callerScope(request);
    if (scope && scope.type !== 'all') {
      // Only the caller's own leads (their assignment, or the one tag they're limited to).
      const cond = scope.type === 'tag' ? 'EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ct.tag_id = ?)' : 'c.assigned_to = ?';
      const arg = scope.type === 'tag' ? scope.tagId : scope.userId;
      list = core.db
        .all<{ id: number }>(`SELECT c.id FROM contacts c WHERE c.saved = 1 AND c.id IN (SELECT value FROM json_each(?)) AND ${cond}`, JSON.stringify(list), arg)
        .map(r => r.id);
    }
    return s.calls.summary(list);
  });

  app.get('/calls/:id/recording', async (request, reply) => {
    const file = s.calls.recording(params(idParam, request).id);
    const inline = INLINE_MEDIA.test(file.mime);
    return reply
      .header('Content-Type', inline ? file.mime : 'application/octet-stream')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${file.name.replace(/[^\w.-]/g, '_')}"`)
      .header('Content-Security-Policy', "default-src 'none'; media-src 'self'; sandbox")
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Cache-Control', 'private, max-age=3600')
      .send(createReadStream(file.path));
  });

  app.get('/inbox/media/:id', async (request, reply) => {
    const { id } = params(idParam, request);
    const query = z.object({ download: z.enum(['1']).optional(), retry: z.enum(['1']).optional() }).parse(request.query);
    const message = s.messages.byId(id);
    if (!message || !mediaKind(message.type)) return reply.status(404).send({ error: 'File not found' });
    let file: { mimetype: string; data: Buffer } | null;
    try {
      file = await s.chatMedia.file(id, { retry: query.retry === '1' });
    } catch {
      return reply.status(503).send({ error: "Couldn't reach WhatsApp to download this file. Check the number is connected and try again." });
    }
    if (!file) return reply.status(404).send({ error: 'WhatsApp no longer has this file. Open the chat on your phone to see it.' });
    // "audio/ogg; codecs=opus" is audio/ogg.
    const mimetype = file.mimetype.split(';')[0].trim().toLowerCase();
    const inline = !query.download && INLINE_MEDIA.test(mimetype);
    const name = downloadName(message.media_name, message.type, mimetype, message.id);
    const asciiName = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');
    return reply
      .header('Content-Type', inline ? mimetype : 'application/octet-stream')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; sandbox")
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Cache-Control', 'private, max-age=86400')
      .send(file.data);
  });

  app.get('/inbox/:id', async request => {
    const { id } = params(idParam, request);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(5000).default(300) }).parse(request.query);
    const sessionId = s.messages.lastSessionFor(id);
    const contact = s.contacts.get(id);
    // Official numbers can only send free-form messages within 24 hours of the customer's last one.
    const official =
      sessionId && s.official.isOfficial(sessionId)
        ? { windowOpenUntil: s.official.windowOpenUntil(sessionId, contact.waChatId ?? chatIdFor(contact.phone)) }
        : null;
    const { messages, hasOlder } = s.messages.thread(id, limit);
    return { contact, messages, hasOlder, sessionId, official };
  });
  // Opening a chat downloads its photos and documents in the background, as WhatsApp Web does.
  app.post('/inbox/:id/media', async request => ({ downloading: s.chatMedia.prepare(params(idParam, request).id) }));

  app.post('/inbox/:id/seen', async request => ({ updated: s.messages.markSeen(params(idParam, request).id) }));

  app.post('/inbox/:id/send', async request => {
    const { id } = params(idParam, request);
    const body = z
      .object({
        text: z.string().max(4096).default(''),
        mediaId: z.coerce.number().int().positive().nullish(),
        sessionId: z.string().min(1).optional(),
      })
      .refine(b => b.text.trim() !== '' || !!b.mediaId, 'Write a message or attach a file')
      .parse(request.body);
    const contact = s.contacts.row(id);
    const sessionId = body.sessionId ?? s.messages.lastSessionFor(id) ?? s.settings.get().defaultSessionId;
    if (!sessionId) throw badRequest('Connect a WhatsApp number first');
    const chatId = contact.wa_chat_id ?? chatIdFor(contact.phone);
    const sent = await s.sender.send(sessionId, chatId, { text: body.text, mediaId: body.mediaId });
    core.db.tx(() => {
      s.messages.recordOutbound({
        contactId: id,
        sessionId,
        chatId,
        waMessageId: sent.messageId,
        body: sent.followUp ? null : body.text,
        mediaId: body.mediaId,
        type: sent.type,
        sourceType: 'manual',
      });
      if (sent.followUp) {
        s.messages.recordOutbound({ contactId: id, sessionId, chatId, waMessageId: sent.followUp.messageId, body: sent.followUp.text, sourceType: 'manual' });
      }
      s.messages.markSeen(id);
    });
    return { messageId: sent.messageId };
  });

  // ---------------------------------------------------------------- settings

  app.get('/settings', async () => s.settings.get());
  app.put('/settings', async request => {
    // Sending limits are part of the plan the platform admin sells; a business can't raise its own.
    const body = { ...((request.body as Record<string, unknown> | null) ?? {}) };
    if (request.auth?.user?.role !== 'platform_admin') delete body.sending;
    // New leads can only be auto-assigned to people who can sign in to this business.
    const auto = (body as { autoAssign?: { userIds?: unknown } }).autoAssign;
    if (auto && Array.isArray(auto.userIds)) for (const userId of auto.userIds) checkTeamMember(Number(userId));
    const before = s.settings.get();
    const next = s.settings.update(body);
    // Turning the Indian/International tags on (or changing the business's country) tags everyone.
    if (next.countryTags && (!before.countryTags || before.defaultCountry !== next.defaultCountry)) s.contacts.retagCountries();
    return next;
  });
}
