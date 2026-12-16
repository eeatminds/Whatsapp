import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ZodError } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Core } from './context.js';
import type { Services } from './services/index.js';
import { HttpError } from './lib/errors.js';
import type { Platform, TenantRuntime } from './platform/platform.js';
import { toPublicUser } from './platform/platform.js';
import { registerAccountRoutes, registerAdminRoutes, type AuthInfo } from './routes/admin.js';
import { OpenWAError } from './openwa/client.js';
import { MetaError } from './meta/client.js';
import { parseCookies, serializeCookie, signSession, verifySession, verifyOpenWASignature } from './lib/crypto.js';
import { isBotUserAgent } from './lib/links.js';
import { CALLER_REFUSED, callerMayUse, isCaller } from './lib/permissions.js';
import { registerDeviceRoutes } from './routes/device.js';
import { CALL_APP_VERSION } from './services/calls.js';

const CALL_APP_FILE = 'wa-reach-calls.apk';
import { registerApiRoutes } from './routes/api.js';
import type { WebhookEnvelope } from './services/inbound.js';

export const SESSION_COOKIE = 'wr_session';
const SESSION_TTL_MS = 30 * 24 * 3_600_000;
const PUBLIC_API = new Set(['/api/auth/login', '/api/auth/logout', '/api/auth/me', '/api/health']);

interface SessionPayload {
  uid: number;
  ver: number;
  /** Business a platform admin has opened. */
  tid?: string | null;
  exp: number;
}

export interface AppOptions {
  /** Directory with the built SPA; null disables static serving (API-only / tests). */
  staticDir?: string | null;
  logger?: boolean;
}

function errorResponse(error: unknown): { status: number; body: Record<string, unknown> } {
  if (error instanceof ZodError) {
    const details = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }));
    const first = details[0];
    return {
      status: 400,
      body: { error: first ? (first.path ? `${first.path}: ${first.message}` : first.message) : 'Invalid request', details },
    };
  }
  if (error instanceof HttpError) return { status: error.statusCode, body: { error: error.message, details: error.details } };
  if (error instanceof MetaError) {
    // Never pass Meta's 401/403 through: the browser would read it as our own sign-in expiring.
    const kind = error.kind;
    if (kind === 'network' || kind === 'unavailable') return { status: 502, body: { error: error.message } };
    if (kind === 'rate_limited') return { status: 429, body: { error: error.message } };
    return { status: 400, body: { error: error.message } };
  }
  if (error instanceof OpenWAError) {
    if (error.kind === 'network') return { status: 502, body: { error: error.message, gateway: true } };
    if (error.kind === 'auth') {
      return { status: 502, body: { error: 'OpenWA rejected our API key. Check OPENWA_API_KEY.', gateway: true } };
    }
    if (error.status >= 400 && error.status < 500) return { status: error.status, body: { error: error.message, gateway: true } };
    return { status: 502, body: { error: error.message, gateway: true } };
  }
  const fastifyError = error as { statusCode?: number; message?: string; validation?: unknown };
  if (fastifyError?.statusCode && fastifyError.statusCode < 500) {
    return { status: fastifyError.statusCode, body: { error: fastifyError.message ?? 'Bad request' } };
  }
  return { status: 500, body: { error: 'Internal server error' } };
}

/** Counts failed sign-ins per key (IP address, and separately per email) in a 15-minute window. */
class LoginLimiter {
  private readonly attempts = new Map<string, { count: number; resetAt: number }>();
  constructor(private readonly max: number) {}
  private entry(key: string): { count: number; resetAt: number } {
    const now = Date.now();
    if (this.attempts.size > 50_000) {
      for (const [k, v] of this.attempts) if (v.resetAt < now) this.attempts.delete(k);
    }
    let entry = this.attempts.get(key);
    if (!entry || entry.resetAt < now) {
      entry = { count: 0, resetAt: now + 15 * 60_000 };
      this.attempts.set(key, entry);
    }
    return entry;
  }
  blocked(key: string): boolean {
    return this.entry(key).count >= this.max;
  }
  fail(key: string): void {
    this.entry(key).count++;
  }
  reset(key: string): void {
    this.attempts.delete(key);
  }
}

/** Reject cross-site state-changing requests (defense in depth on top of SameSite=Lax cookies). */
function sameOrigin(request: FastifyRequest, publicUrl: string | null): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host;
    // Proxies differ in which header keeps the browser's host (GitHub Codespaces rewrites Host and
    // X-Forwarded-Host inconsistently), so accept a match on any of them or on the configured PUBLIC_URL.
    const forwarded = request.headers['x-forwarded-host'];
    const candidates = [request.headers.host, ...(Array.isArray(forwarded) ? forwarded : String(forwarded ?? '').split(','))]
      .map(h => h?.trim())
      .filter(Boolean);
    if (publicUrl) candidates.push(new URL(publicUrl).host);
    return candidates.includes(originHost);
  } catch {
    return false;
  }
}

export async function buildApp(platform: Platform, options: AppOptions = {}): Promise<FastifyInstance> {
  const config = platform.config;
  const app = Fastify({
    logger: options.logger
      ? {
          level: process.env.LOG_LEVEL ?? 'info',
          // Log paths without query strings: searches and filters can contain customers' names and numbers.
          serializers: {
            req: (req: { method: string; url: string; ip?: string }) => ({ method: req.method, url: req.url.split('?')[0], ip: req.ip }),
          },
        }
      : false,
    // Trust X-Forwarded-* only from proxies on private networks (Docker, a local nginx/Caddy), so a
    // client on the internet cannot spoof its IP past the login rate limit. TRUST_PROXY overrides.
    trustProxy: process.env.TRUST_PROXY ?? 'loopback,linklocal,uniquelocal',
    bodyLimit: 2 * 1024 * 1024,
  });
  app.decorateRequest('auth', null);

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    if (config.cookieSecure || _request.protocol === 'https') reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!reply.hasHeader('Content-Security-Policy')) reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-src https://www.youtube-nocookie.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    const { status, body } = errorResponse(error);
    if (status >= 500) request.log.error(error);
    void reply.status(status).send(body);
  });

  // ---------------------------------------------------------------- auth

  // 10 wrong passwords per address, and 20 per account from anywhere, per 15 minutes.
  const ipLimiter = new LoginLimiter(10);
  const emailLimiter = new LoginLimiter(20);
  const tenantContext = new AsyncLocalStorage<TenantRuntime>();

  const sessionCookie = (request: FastifyRequest, payload: Omit<SessionPayload, 'exp'> | null): string => {
    const secure = config.cookieSecure || request.protocol === 'https';
    if (!payload) return serializeCookie(SESSION_COOKIE, '', { maxAgeSeconds: 0, secure });
    const token = signSession({ ...payload, exp: Date.now() + SESSION_TTL_MS }, config.appSecret);
    return serializeCookie(SESSION_COOKIE, token, { maxAgeSeconds: SESSION_TTL_MS / 1000, secure });
  };

  const resolveAuth = (request: FastifyRequest): AuthInfo | null => {
    const apiKey = request.headers['x-api-key'];
    if (typeof apiKey === 'string' && apiKey) {
      const tenantId = platform.tenantByApiKey(apiKey);
      return tenantId ? { user: null, tenantId, via: 'api_key', impersonating: false } : null;
    }
    const payload = verifySession<SessionPayload>(parseCookies(request.headers.cookie)[SESSION_COOKIE], config.appSecret);
    if (!payload) return null;
    const user = platform.user(payload.uid);
    if (!user || user.disabled || user.session_version !== payload.ver) return null;
    if (user.role === 'platform_admin') {
      const tenantId = payload.tid && platform.db.get('SELECT 1 FROM tenants WHERE id = ?', payload.tid) ? payload.tid : null;
      return { user, tenantId, via: 'cookie', impersonating: !!tenantId };
    }
    return { user, tenantId: user.tenant_id, via: 'cookie', impersonating: false };
  };

  // Callback-style hook so the rest of the request runs inside the business's context.
  app.addHook('onRequest', (request, reply, done) => {
    // Decide on the route that actually matched, never the raw URL: the router decodes paths, so a
    // raw-URL check can be sidestepped with encodings like /%61pi/... . Unmatched URLs have no route.
    const path = request.routeOptions.url ?? '';
    if (!path.startsWith('/api/') || PUBLIC_API.has(path)) return done();
    const auth = resolveAuth(request);
    if (!auth) return void reply.status(401).send({ error: 'Authentication required' });
    if (request.method !== 'GET' && request.method !== 'HEAD' && auth.via === 'cookie' && !sameOrigin(request, config.publicUrl)) {
      return void reply.status(403).send({ error: 'Cross-origin request refused' });
    }
    request.auth = auth;
    // Callers only get the Leads page: refuse everything else here, before any route runs.
    if (auth.user?.role === 'caller' && !callerMayUse(request.method, path)) {
      return void reply.status(403).send({ error: CALLER_REFUSED });
    }
    const isAdmin = auth.user?.role === 'platform_admin';
    if (path.startsWith('/api/admin/')) {
      if (!isAdmin) return void reply.status(403).send({ error: 'Platform admins only' });
      return done();
    }
    if (!auth.tenantId) {
      return void reply.status(403).send({ error: isAdmin ? 'Open a business from the admin panel first' : 'No business on this account' });
    }
    if (path.startsWith('/api/account')) return done();
    // A lapsed or suspended business can still look around, but not change anything.
    if (request.method !== 'GET' && request.method !== 'HEAD' && !isAdmin) {
      try {
        platform.assertWritable(auth.tenantId);
      } catch (error) {
        const { status, body } = errorResponse(error);
        return void reply.status(status).send(body);
      }
    }
    let runtime: TenantRuntime;
    try {
      runtime = platform.runtime(auth.tenantId);
    } catch {
      return void reply.status(404).send({ error: 'Business not found' });
    }
    tenantContext.run(runtime, () => done());
  });

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/auth/me', async request => {
    const settings = platform.settings();
    const brand = { brandName: settings.brandName, supportContact: settings.supportContact, currencySymbol: settings.currencySymbol };
    const auth = resolveAuth(request);
    if (!auth || !auth.user) return { authenticated: false, brand };
    const tenant = auth.tenantId ? platform.tenant(auth.tenantId) : null;
    return {
      authenticated: true,
      brand,
      user: toPublicUser(auth.user),
      // Callers see the business's name, not its plan, price or payments.
      tenant: tenant && auth.user.role === 'caller' ? { id: tenant.id, name: tenant.name, status: tenant.status, access: tenant.access } : tenant,
      impersonating: auth.impersonating,
    };
  });

  app.post('/api/auth/login', async (request, reply) => {
    const body = (request.body ?? {}) as { email?: unknown; password?: unknown };
    if (typeof body.email !== 'string' || typeof body.password !== 'string' || body.email.length > 200 || body.password.length > 200) {
      return reply.status(400).send({ error: 'Enter your email and password' });
    }
    const ipKey = `ip:${request.ip}`;
    const emailKey = `email:${body.email.trim().toLowerCase()}`;
    if (ipLimiter.blocked(ipKey) || emailLimiter.blocked(emailKey)) {
      return reply.status(429).send({ error: 'Too many attempts. Try again in 15 minutes.' });
    }
    const user = platform.authenticate(body.email, body.password);
    if (!user) {
      ipLimiter.fail(ipKey);
      emailLimiter.fail(emailKey);
      return reply.status(401).send({ error: 'Wrong email or password' });
    }
    ipLimiter.reset(ipKey);
    emailLimiter.reset(emailKey);
    reply.header('Set-Cookie', sessionCookie(request, { uid: user.id, ver: user.session_version }));
    return { authenticated: true };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    reply.header('Set-Cookie', sessionCookie(request, null));
    return { authenticated: false };
  });

  const enter = (request: FastifyRequest, tenantId: string | null): string => {
    const user = request.auth!.user!;
    return sessionCookie(request, { uid: user.id, ver: user.session_version, tid: tenantId });
  };

  await app.register(async scope => registerAdminRoutes(scope, platform, enter), { prefix: '/api/admin' });
  await app.register(async scope => registerAccountRoutes(scope, platform), { prefix: '/api/account' });

  // ---------------------------------------------------------------- the WA Reach Calls phone app

  // The APK ships with the web app (web/public/downloads); CALL_APP_URL can point somewhere else.
  const callAppFile = options.staticDir ? join(options.staticDir, 'downloads', CALL_APP_FILE) : null;
  const callAppUrl = (): string | null => {
    const custom = process.env.CALL_APP_URL?.trim();
    if (custom) return custom;
    // The version in the link: a phone or browser that kept an older download fetches the new one.
    return callAppFile && existsSync(callAppFile) ? `${config.publicUrl ?? ''}/downloads/${CALL_APP_FILE}?v=${CALL_APP_VERSION}` : null;
  };
  await app.register(async scope => registerDeviceRoutes(scope, platform, { ipLimiter, emailLimiter, appUrl: callAppUrl }), { prefix: '/device-api' });

  // ---------------------------------------------------------------- OpenWA webhooks (raw body, HMAC), one URL per business

  await app.register(async scope => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 5 * 1024 * 1024 }, (_req, body, done) => {
      done(null, body);
    });
    scope.post('/webhooks/openwa/:tenantId', async (request, reply) => {
      const raw = request.body as Buffer;
      if (!Buffer.isBuffer(raw) || !verifyOpenWASignature(raw, request.headers['x-openwa-signature'] as string | undefined, config.openwa.webhookSecret)) {
        return reply.status(401).send({ error: 'Invalid signature' });
      }
      const { tenantId } = request.params as { tenantId: string };
      let runtime: TenantRuntime;
      try {
        runtime = platform.runtime(tenantId);
      } catch {
        return reply.status(404).send({ error: 'Unknown business' });
      }
      let envelope: WebhookEnvelope;
      try {
        envelope = JSON.parse(raw.toString('utf8')) as WebhookEnvelope;
      } catch {
        return reply.status(400).send({ error: 'Invalid JSON' });
      }
      // A webhook can only speak for sessions this business owns.
      if (typeof envelope?.sessionId === 'string' && !runtime.scope.owns(envelope.sessionId)) return { ok: true, outcome: 'ignored' };
      const key = request.headers['x-openwa-idempotency-key'];
      const outcome = await runtime.services.inbound.handle(envelope, typeof key === 'string' ? key : undefined);
      return { ok: true, outcome };
    });
  });

  // ---------------------------------------------------------------- Meta Cloud API webhooks, one URL per business

  const metaRuntime = (tenantId: string): TenantRuntime | null => {
    if (!/^[a-z0-9]{4,12}$/.test(tenantId)) return null;
    try {
      return platform.runtime(tenantId);
    } catch {
      return null;
    }
  };

  await app.register(async scope => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 5 * 1024 * 1024 }, (_req, body, done) => {
      done(null, body);
    });
    // Meta's subscription check when the business saves the callback URL in their Meta app.
    scope.get('/webhooks/meta/:tenantId', async (request, reply) => {
      const runtime = metaRuntime((request.params as { tenantId: string }).tenantId);
      const query = request.query as Record<string, unknown>;
      const challenge = query['hub.challenge'];
      if (!runtime || typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(challenge)) return reply.status(403).send({ error: 'Forbidden' });
      if (!runtime.services.official.acceptVerification(query['hub.mode'], query['hub.verify_token'])) return reply.status(403).send({ error: 'Forbidden' });
      return reply.type('text/plain').send(challenge);
    });
    scope.post('/webhooks/meta/:tenantId', async (request, reply) => {
      const runtime = metaRuntime((request.params as { tenantId: string }).tenantId);
      if (!runtime) return reply.status(404).send({ error: 'Unknown business' });
      const raw = request.body as Buffer;
      const signature = request.headers['x-hub-signature-256'] as string | undefined;
      // Signed with the app secret of one of this business's own Meta apps, or refused.
      const secrets = runtime.services.official.appSecrets();
      if (!Buffer.isBuffer(raw) || !secrets.some(secret => verifyOpenWASignature(raw, signature, secret))) {
        return reply.status(401).send({ error: 'Invalid signature' });
      }
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        return reply.status(400).send({ error: 'Invalid JSON' });
      }
      const counts = await runtime.services.inbound.handleMeta(payload as Parameters<typeof runtime.services.inbound.handleMeta>[0]);
      return { ok: true, ...counts };
    });
  });

  // ---------------------------------------------------------------- lead links (public; the secret token is the credential)

  const leadHits = new Map<string, { count: number; resetAt: number }>();
  const leadRateOk = (key: string): boolean => {
    const now = Date.now();
    if (leadHits.size > 10_000) for (const [k, v] of leadHits) if (v.resetAt < now) leadHits.delete(k);
    const entry = leadHits.get(key);
    if (!entry || entry.resetAt < now) {
      leadHits.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    return ++entry.count <= 120;
  };

  await app.register(async scope => {
    // Plain HTML forms post url-encoded fields; Apps Script and Wix post JSON (sometimes as text/plain).
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    scope.addContentTypeParser('text/plain', { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) => {
      try {
        done(null, JSON.parse(String(body)));
      } catch {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      }
    });
    // Website forms post from another domain; the link carries no cookies, so any origin may call it.
    const cors = (reply: FastifyReply) =>
      reply.header('Access-Control-Allow-Origin', '*').header('Access-Control-Allow-Methods', 'POST, OPTIONS').header('Access-Control-Allow-Headers', 'Content-Type');
    scope.options('/hooks/leads/:tenantId/:token', async (_request, reply) => cors(reply).status(204).send());
    scope.post('/hooks/leads/:tenantId/:token', { bodyLimit: 64 * 1024 }, async (request, reply) => {
      cors(reply);
      const { tenantId, token } = request.params as { tenantId: string; token: string };
      const runtime = metaRuntime(tenantId);
      const source = runtime?.services.leads.byToken(token);
      // Starts with "Unknown lead link": the sheet script looks for that to tell a stale link apart.
      if (!runtime || !source) {
        return reply.status(404).send({ ok: false, error: 'Unknown lead link. It was reset or deleted: copy the current one from WA Reach (Lead sources)' });
      }
      if (!source.active) return reply.status(403).send({ ok: false, error: 'This lead link is switched off' });
      // A Google Sheet script checking in: which tabs to read (not a lead, so not rate limited as one).
      const raw: unknown = request.body ?? {};
      const fields = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : null;
      const control = fields?._wa_reach;
      if (fields) delete fields._wa_reach;
      const body = fields ?? raw;
      if (control === 'sync') return { ok: true, ...runtime.services.leads.sheetSync(source, fields?.tabs) };
      if (!leadRateOk(`${tenantId}:${source.id}`)) return reply.status(429).send({ ok: false, error: 'Too many leads at once; try again in a minute' });
      const result = runtime.services.leads.receive(source, body, { backfill: control === 'backfill' });
      if (!result.ok) return reply.status(422).send({ ok: false, error: result.error });
      // Send the welcome message now rather than on the next tick, when the business may send.
      if (platform.canSend(tenantId)) void runtime.services.dispatcher.tick().catch(() => undefined);
      if (source.thankYouUrl && String(request.headers['content-type'] ?? '').includes('x-www-form-urlencoded')) {
        return reply.redirect(source.thankYouUrl, 303);
      }
      return { ok: true, created: result.created, duplicate: result.duplicate };
    });
  });

  // ---------------------------------------------------------------- calls from a calling service (public; the link's token and the secret header are the credentials)

  const callHits = new Map<string, { count: number; resetAt: number }>();
  const callRateOk = (key: string): boolean => {
    const now = Date.now();
    if (callHits.size > 10_000) for (const [k, v] of callHits) if (v.resetAt < now) callHits.delete(k);
    const entry = callHits.get(key);
    if (!entry || entry.resetAt < now) {
      callHits.set(key, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    return ++entry.count <= 300;
  };

  await app.register(async scope => {
    // Superfone posts JSON; other services may post url-encoded fields or JSON as text/plain.
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 256 * 1024 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    scope.addContentTypeParser('text/plain', { parseAs: 'string', bodyLimit: 256 * 1024 }, (_req, body, done) => {
      try {
        done(null, JSON.parse(String(body)));
      } catch {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      }
    });
    scope.post('/hooks/calls/:tenantId/:token', { bodyLimit: 256 * 1024 }, async (request, reply) => {
      const { tenantId, token } = request.params as { tenantId: string; token: string };
      const runtime = metaRuntime(tenantId);
      const service = runtime?.services.callServices.byToken(token) ?? null;
      if (!runtime || !service) {
        return reply.status(404).send({ ok: false, error: 'Unknown calls link. It was reset or removed: copy the current one from WA Reach (Calls → Calling service)' });
      }
      if (!callRateOk(`${tenantId}:${service.id}`)) return reply.status(429).send({ ok: false, error: 'Too many deliveries at once; try again in a minute' });
      // The secret header first, so nothing about the link is told to someone without it.
      if (!runtime.services.callServices.authorized(service, request.headers.authorization)) {
        return reply.status(401).send({ ok: false, error: 'Missing or wrong Authorization header: copy it again from WA Reach' });
      }
      if (!service.active) return reply.status(403).send({ ok: false, error: 'This calls link is switched off in WA Reach' });
      const result = runtime.services.callServices.receive(service, request.body ?? null);
      // Answer at once (services expect a reply within seconds); a recording is downloaded afterwards.
      void runtime.services.callServices.work().catch(error => app.log.warn(`Call recording download failed: ${String(error)}`));
      return result.ok ? { ok: true, result: result.result } : { ok: false, result: result.result, error: result.error };
    });
  });

  // ---------------------------------------------------------------- click tracking

  const redirect = async (request: FastifyRequest<{ Params: { tenantId: string; code: string; token?: string } }>, reply: FastifyReply) => {
    const { tenantId, code, token } = request.params;
    if (!/^[a-z0-9]{4,12}$/.test(tenantId) || !/^[A-Za-z0-9]{4,16}$/.test(code) || (token && !/^[a-f0-9]{8,32}$/.test(token))) {
      return reply.status(404).type('text/plain').send('Link not found');
    }
    let runtime: TenantRuntime;
    try {
      runtime = platform.runtime(tenantId);
    } catch {
      return reply.status(404).type('text/plain').send('Link not found');
    }
    const userAgent = request.headers['user-agent'];
    const url = runtime.services.campaigns.recordClick(code, token ?? null, userAgent, isBotUserAgent(userAgent));
    if (!url) return reply.status(404).type('text/plain').send('Link not found');
    reply.header('Cache-Control', 'no-store');
    return reply.redirect(url, 302);
  };
  app.get('/t/:tenantId/r/:code', redirect);
  app.get('/t/:tenantId/r/:code/:token', redirect);

  // ---------------------------------------------------------------- business API + SPA

  const current = (): TenantRuntime => {
    const runtime = tenantContext.getStore();
    if (!runtime) throw new HttpError(403, 'No business selected');
    return runtime;
  };
  const core = new Proxy({} as Core, { get: (_target, key) => current().core[key as keyof Core] });
  const services = new Proxy({} as Services, { get: (_target, key) => current().services[key as keyof Services] });
  await app.register(
    async scope => {
      // Second, independent check: every business route needs a signed-in business context.
      scope.addHook('onRequest', async request => {
        if (!request.auth?.tenantId || !tenantContext.getStore()) throw new HttpError(401, 'Authentication required');
        if (isCaller(request) && !callerMayUse(request.method, request.routeOptions.url ?? '')) throw new HttpError(403, CALLER_REFUSED);
      });
      await registerApiRoutes(scope, core, services, {
        metaGuideVideoUrl: () => platform.settings().metaGuideVideoUrl || null,
        supportContact: () => platform.settings().supportContact || null,
        callApp: () => ({ url: callAppUrl(), version: CALL_APP_VERSION }),
        team: () =>
          platform
            .users(current().tenantId)
            .filter(u => !u.disabled && u.role !== 'platform_admin')
            .map(u => ({ id: u.id, name: u.name, email: u.email, role: u.role as 'owner' | 'member' | 'caller', callApp: u.callApp })),
      });
    },
    { prefix: '/api' },
  );

  const staticDir = options.staticDir;
  if (staticDir && existsSync(join(staticDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: staticDir, wildcard: false, index: 'index.html' });
    app.setNotFoundHandler((request, reply) => {
      const path = request.url.split('?')[0];
      if (request.method === 'GET' && !path.startsWith('/api/') && !path.startsWith('/webhooks/')) {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.status(404).send({ error: 'Not found' });
    });
  } else {
    app.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: 'Not found' }));
  }

  return app;
}
