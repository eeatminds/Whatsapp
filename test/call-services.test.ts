import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestEnv, type TestEnv } from './helpers.js';
import { MIGRATIONS } from '../server/db/schema.js';
import { openDatabase } from '../server/db/database.js';
import { downloadPublic, isPublicAddress, publicOnlyLookup, UnsafeLinkError } from '../server/lib/safe-download.js';
import { parseCallTime, parseSuperfone } from '../server/services/call-services.js';

let env: TestEnv;
beforeEach(async () => {
  env = await createTestEnv();
});
afterEach(async () => {
  await env.close();
});

async function login(email: string, password: string): Promise<string> {
  const res = await env.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });
  expect(res.statusCode, `sign in as ${email}`).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0];
}

function as(cookie: string) {
  return async (method: string, url: string, body?: unknown) => {
    const res = await env.app.inject({ method: method as 'GET', url, payload: body as object | undefined, headers: { cookie } });
    let parsed: any = res.body;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      // Audio stays as it is.
    }
    return { status: res.statusCode, body: parsed, headers: res.headers };
  };
}

/** A delivery from the service to its link. */
async function deliver(url: string, body: unknown, headers: Record<string, string> = {}, contentType = 'application/json') {
  const path = new URL(url).pathname;
  const payload = contentType === 'application/json' ? JSON.stringify(body) : String(body);
  const res = await env.app.inject({ method: 'POST', url: path, payload, headers: { 'content-type': contentType, ...headers } });
  return { status: res.statusCode, body: res.json() };
}

const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypM4A isomiso2mp41', 'latin1'), Buffer.alloc(64)]);

/** A Superfone "All calls" notification, as its docs describe it. */
function superfoneCall(overrides: Record<string, unknown> = {}) {
  return {
    event: 'ALL_CALLS',
    superfone_number: '+918069000000',
    organization_name: 'Test Shop',
    cdr_id: 101,
    cdr_uuid: '7b0c7f8e-0000-4000-8000-000000000101',
    cdr_request_uuid: null,
    cdr_call_type: 'OUTBOUND',
    cdr_phone: '+919876500001',
    contact_phones: [{ phone: '+919876500001', customer_id: 9 }],
    staff_first_name: 'Ramgopal',
    staff_last_name: '',
    staff_phone: '+919000011111',
    cdr_start: '2026-09-25T05:50:00.000Z',
    cdr_answer: '2026-09-25T05:50:08.000Z',
    cdr_end: '2026-09-25T05:52:13.000Z',
    cdr_ringing_duration: 8,
    cdr_duration: 125,
    cdr_disposition: 'ANSWER',
    ivr_inputs: [],
    ...overrides,
  };
}

describe('calls from a calling service', () => {
  it('keeps Superfone calls with leads under the matched team member, and nothing about other calls', async () => {
    const admin = as(await login(env.owner.email, env.owner.password));
    const ram = (await admin('POST', '/api/account/users', { email: 'ram@shop.example', name: 'Ramgopal', role: 'caller' })).body;
    const priya = (await admin('POST', '/api/account/users', { email: 'priya@shop.example', name: 'Priya', role: 'member' })).body;
    const asha = (await env.api('POST', '/api/contacts', { phone: '+91 98765 00001', name: 'Asha' })).body.contact.id;
    const ravi = (await env.api('POST', '/api/contacts', { phone: '+91 98765 00002', name: 'Ravi' })).body.contact.id;
    await admin('POST', '/api/leads/assign', { ids: [ravi], userId: ram.user.id });

    // Before anything is connected, remarks aren't checked for calls.
    expect((await admin('GET', `/api/calls/summary?ids=${asha}`)).body.tracking).toBe(false);

    const created = await admin('POST', '/api/call-services', { provider: 'superfone' });
    expect(created.status).toBe(200);
    const service = created.body.service;
    expect(service).toMatchObject({ provider: 'superfone', name: 'Superfone', active: true, requireHeader: true, staff: [] });
    expect(service.url).toMatch(new RegExp(`^https://reach\\.example\\.com/hooks/calls/${env.tenantId}/[A-Za-z0-9]{32}$`));
    expect(service.header.value).toMatch(/^Bearer [A-Za-z0-9]{40}$/);
    const auth = { authorization: service.header.value };
    // The secret is stored encrypted, never as it is.
    const stored = env.core.db.get<{ secret: string }>('SELECT secret FROM call_services WHERE id = ?', service.id)!;
    expect(stored.secret).not.toContain(service.header.value.slice(7));
    expect((await admin('GET', `/api/calls/summary?ids=${asha}`)).body.tracking).toBe(true);

    // Only with the secret header, on the current link.
    expect((await deliver(service.url, superfoneCall())).status).toBe(401);
    expect((await deliver(service.url, superfoneCall(), { authorization: 'Bearer wrong-secret' })).status).toBe(401);
    expect((await deliver(service.url.replace(/[A-Za-z0-9]{32}$/, 'a'.repeat(32)), superfoneCall(), auth)).status).toBe(404);
    expect(env.core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM calls')!.n).toBe(0);

    // An answered call out to a lead, by staff whose name is exactly one team member's.
    const first = await deliver(service.url, superfoneCall(), auth);
    expect(first).toMatchObject({ status: 200, body: { ok: true, result: 'saved' } });
    // Superfone may send a notification twice: kept once.
    expect((await deliver(service.url, superfoneCall(), auth)).body.result).toBe('duplicate');
    let calls = (await admin('GET', '/api/calls')).body.items;
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      userId: ram.user.id,
      contactId: asha,
      phone: '919876500001',
      direction: 'outgoing',
      duration: 125,
      answered: true,
      device: 'Superfone',
      source: 'service',
      startedAt: '2026-09-25T05:50:00.000Z',
      recording: 'pending',
    });

    // A call with someone who isn't a lead: nothing about it is kept, not even the number.
    const stranger = await deliver(service.url, superfoneCall({ cdr_uuid: 'stranger-1', cdr_phone: '+919811122233', contact_phones: [] }), auth);
    expect(stranger.body.result).toBe('not_lead');
    const strangerRow = env.core.db.get<Record<string, unknown>>("SELECT * FROM call_service_events WHERE status = 'not_lead'")!;
    expect(strangerRow).toMatchObject({ payload: null, contact_id: null, external_id: null, staff_key: null });
    expect(JSON.stringify(env.core.db.all('SELECT * FROM call_service_events'))).not.toContain('9811122233');

    // A missed call from Ravi that nobody at Superfone picked up: his person's to call back.
    const missed = await deliver(
      service.url,
      superfoneCall({
        event: 'MISSED_CALL',
        cdr_uuid: 'missed-1',
        cdr_call_type: 'INBOUND',
        cdr_phone: '+919876500002',
        staff_first_name: null,
        staff_last_name: null,
        staff_phone: null,
        cdr_answer: null,
        cdr_duration: 0,
        cdr_disposition: 'NOANSWER',
      }),
      auth,
    );
    expect(missed.body.result).toBe('saved');

    // An incoming call answered only by the menu (IVR): nobody talked, so it's missed.
    await deliver(service.url, superfoneCall({ cdr_uuid: 'ivr-1', cdr_call_type: 'INBOUND', cdr_start: '2026-09-25T05:40:00.000Z', cdr_disposition: 'IVR_ANSWERED', cdr_duration: 40 }), auth);
    calls = (await admin('GET', '/api/calls')).body.items;
    expect(calls.find((c: any) => c.contactId === ravi)).toMatchObject({ direction: 'missed', duration: 0, userId: ram.user.id, recording: 'none' });
    expect(calls.find((c: any) => c.startedAt === '2026-09-25T05:40:00.000Z')).toMatchObject({ direction: 'missed', duration: 0 });

    // The recording can arrive before the call itself: the call is kept from it, then completed.
    env.s.callServices.fetchRecording = async url => {
      expect(url).toBe('https://superfone-recordings.s3.ap-south-1.amazonaws.com/rec-2.mp3?X-Amz-Signature=abc');
      return M4A;
    };
    const recordingFirst = await deliver(
      service.url,
      {
        event: 'CDR_RECORDING_AVAILABLE',
        cdr_uuid: 'call-2',
        cdr_call_type: 'INBOUND',
        cdr_phone: '+919876500001',
        staff_first_name: 'Ramgopal',
        staff_phone: '+919000011111',
        cdr_start: '2026-09-25T05:55:00.000Z',
        cdr_duration: 0,
        cdr_recording_url: 'https://superfone-recordings.s3.ap-south-1.amazonaws.com/rec-2.mp3?X-Amz-Signature=abc',
        cdr_recording_status: 'OK',
      },
      auth,
    );
    expect(recordingFirst.body.result).toBe('saved');
    await env.s.callServices.work();
    const finalRecord = await deliver(service.url, superfoneCall({ cdr_uuid: 'call-2', cdr_call_type: 'INBOUND', cdr_start: '2026-09-25T05:55:00.000Z', cdr_duration: 300 }), auth);
    expect(finalRecord.body.result).toBe('updated');
    const call2 = (await admin('GET', '/api/calls')).body.items.find((c: any) => c.startedAt === '2026-09-25T05:55:00.000Z');
    expect(call2).toMatchObject({ direction: 'incoming', duration: 300, recording: 'saved', recordingMime: 'audio/mp4' });
    const audio = await admin('GET', `/api/calls/${call2.id}/recording`);
    expect(audio.status).toBe(200);
    expect(audio.headers['content-type']).toBe('audio/mp4');
    // The recording link (it carries a signature) isn't kept once used.
    expect(JSON.stringify(env.core.db.all('SELECT payload FROM call_service_events'))).not.toContain('X-Amz-Signature');

    // Staff nobody can be sure of wait until the admin says who they are.
    const unknown = await deliver(
      service.url,
      superfoneCall({ cdr_uuid: 'call-3', cdr_start: '2026-09-25T05:58:00.000Z', staff_first_name: 'Priya', staff_last_name: 'Sharma', staff_phone: '+919000022222' }),
      auth,
    );
    expect(unknown.body.result).toBe('waiting_staff');
    expect((await admin('GET', '/api/calls')).body.items).toHaveLength(4);
    let view = (await admin('GET', '/api/call-services')).body.items[0];
    expect(view.waiting).toBe(1);
    const priyaStaff = view.staff.find((st: any) => st.name === 'Priya Sharma');
    expect(priyaStaff).toMatchObject({ phone: '919000022222', userId: null, waiting: 1, calls: 1 });
    expect(view.staff.find((st: any) => st.name === 'Ramgopal')).toMatchObject({ userId: ram.user.id, phone: '919000011111' });
    expect((await admin('PUT', `/api/call-services/${service.id}/staff/${priyaStaff.id}`, { userId: 999999 })).status).toBe(400);
    const matched = await admin('PUT', `/api/call-services/${service.id}/staff/${priyaStaff.id}`, { userId: priya.user.id });
    expect(matched.body).toEqual({ stored: 1, moved: 0 });
    expect((await admin('GET', '/api/calls')).body.items.find((c: any) => c.startedAt === '2026-09-25T05:58:00.000Z')).toMatchObject({ userId: priya.user.id });
    view = (await admin('GET', '/api/call-services')).body.items[0];
    expect(view.waiting).toBe(0);
    // Matched to the wrong person by mistake: their calls move with the fix.
    const fixed = await admin('PUT', `/api/call-services/${service.id}/staff/${priyaStaff.id}`, { userId: ram.user.id });
    expect(fixed.body).toEqual({ stored: 0, moved: 1 });

    // Per person: the service shows as where their calls come from.
    const report = (await admin('GET', '/api/calls/report')).body;
    expect(report.services.map((x: any) => x.userId)).toContain(ram.user.id);
    expect(report.people.find((p: any) => p.userId === ram.user.id).calls).toBe(5);

    // The delivery log says what became of each delivery.
    const log = (await admin('GET', `/api/call-services/${service.id}/events`)).body.items;
    expect(log.map((e: any) => e.status)).toEqual(expect.arrayContaining(['saved', 'duplicate', 'not_lead', 'updated']));

    // A caller can't see the link or its secret.
    const caller = as(await login('ram@shop.example', ram.password));
    expect((await caller('GET', '/api/call-services')).status).toBe(403);

    // Switched off: refused. A new link: the old one stops working at once.
    await admin('PUT', `/api/call-services/${service.id}`, { active: false });
    expect((await deliver(service.url, superfoneCall({ cdr_uuid: 'call-4' }), auth)).status).toBe(403);
    const reset = (await admin('POST', `/api/call-services/${service.id}/reset`)).body.service;
    expect(reset.url).not.toBe(service.url);
    expect(reset.header.value).not.toBe(service.header.value);
    expect((await deliver(service.url, superfoneCall({ cdr_uuid: 'call-4' }), auth)).status).toBe(404);
    expect((await deliver(reset.url, superfoneCall({ cdr_uuid: 'call-4' }), auth)).status).toBe(401);

    // Disconnected: the link is gone; calls already kept stay.
    await admin('DELETE', `/api/call-services/${service.id}`);
    expect((await admin('GET', '/api/call-services')).body.items).toEqual([]);
    expect((await deliver(reset.url, superfoneCall({ cdr_uuid: 'call-5' }), { authorization: reset.header.value })).status).toBe(404);
    expect((await admin('GET', '/api/calls')).body.items).toHaveLength(5);
  });

  it('gives up on a recording link that points inside the server', async () => {
    const admin = as(await login(env.owner.email, env.owner.password));
    await admin('POST', '/api/account/users', { email: 'ram@shop.example', name: 'Ramgopal', role: 'caller' });
    await env.api('POST', '/api/contacts', { phone: '+91 98765 00001', name: 'Asha' });
    const service = (await admin('POST', '/api/call-services', { provider: 'superfone' })).body.service;
    const auth = { authorization: service.header.value };
    await deliver(service.url, superfoneCall(), auth);
    // The real downloader, pointed at this machine.
    await deliver(service.url, { ...superfoneCall(), event: 'CDR_RECORDING_AVAILABLE', cdr_recording_url: 'https://127.0.0.1/admin/secrets.mp3' }, auth);
    await env.s.callServices.work();
    const call = (await admin('GET', '/api/calls')).body.items[0];
    expect(call.recording).toBe('none');
    const failed = env.core.db.get<{ detail: string; payload: string | null }>("SELECT detail, payload FROM call_service_events WHERE status = 'failed'")!;
    expect(failed).toEqual({ detail: 'The link points to a private address', payload: null });
  });

  it('reads any other service once its fields are chosen', async () => {
    const admin = as(await login(env.owner.email, env.owner.password));
    const ram = (await admin('POST', '/api/account/users', { email: 'ram@shop.example', name: 'Ramgopal', role: 'caller' })).body;
    const asha = (await env.api('POST', '/api/contacts', { phone: '+91 98765 00001', name: 'Asha' })).body.contact.id;
    const service = (await admin('POST', '/api/call-services', { provider: 'generic', name: 'Exotel' })).body.service;
    expect(service).toMatchObject({ provider: 'generic', name: 'Exotel', mapping: null, sample: null });
    const auth = { authorization: service.header.value };

    // The first delivery is kept to choose the fields from; no call is kept yet.
    const form = 'CallSid=ex-1&CallFrom=09876500001&AgentNumber=09000011111&AgentName=Ramgopal&Direction=incoming&Status=completed&StartTime=2026-09-25+11:20:00&ConversationDuration=95&RecordingUrl=https://recordings.example.com/ex-1.mp3';
    const sample = await deliver(service.url, form, auth, 'application/x-www-form-urlencoded');
    expect(sample.body).toEqual({ ok: true, result: 'sample' });
    let view = (await admin('GET', '/api/call-services')).body.items[0];
    expect(view.sample.find((f: any) => f.path === 'CallFrom').value).toBe('09876500001');
    expect(view.guess).toMatchObject({
      customer: 'CallFrom',
      staff: 'AgentNumber',
      staffName: 'AgentName',
      startedAt: 'StartTime',
      duration: 'ConversationDuration',
      direction: { path: 'Direction', incoming: 'incoming' },
      answered: { path: 'Status' },
      recording: 'RecordingUrl',
      callId: 'CallSid',
    });

    const saved = await admin('PUT', `/api/call-services/${service.id}`, { mapping: view.guess });
    expect(saved.status).toBe(200);
    // The sample (which may hold numbers that aren't leads) goes once the fields are chosen.
    expect(saved.body.service.sample).toBeNull();
    env.s.callServices.fetchRecording = async () => M4A;
    expect((await deliver(service.url, form, auth, 'application/x-www-form-urlencoded')).body.result).toBe('saved');
    const missedForm = form.replace('ex-1', 'ex-2').replace('completed', 'no-answer').replace('11:20:00', '11:30:00').replace('ConversationDuration=95', 'ConversationDuration=0');
    expect((await deliver(service.url, missedForm, auth, 'application/x-www-form-urlencoded')).body.result).toBe('saved');
    await env.s.callServices.work();
    const calls = (await admin('GET', '/api/calls')).body.items;
    expect(calls).toHaveLength(2);
    // "2026-09-25 11:20:00" with no zone is the business's time (India): 05:50 UTC.
    expect(calls.find((c: any) => c.startedAt === '2026-09-25T05:50:00.000Z')).toMatchObject({
      contactId: asha,
      userId: ram.user.id,
      direction: 'incoming',
      duration: 95,
      device: 'Exotel',
      recording: 'saved',
    });
    expect(calls.find((c: any) => c.startedAt === '2026-09-25T06:00:00.000Z')).toMatchObject({ direction: 'missed', duration: 0, recording: 'none' });

    // A service that can't add a header can be let in with the link alone (the admin's choice).
    expect((await deliver(service.url, form.replace('ex-1', 'ex-3'), {}, 'application/x-www-form-urlencoded')).status).toBe(401);
    await admin('PUT', `/api/call-services/${service.id}`, { requireHeader: false });
    expect((await deliver(service.url, form.replace('ex-1', 'ex-3'), {}, 'application/x-www-form-urlencoded')).status).toBe(200);
  });

  it('keeps the phone app calls already on record when the calls table gains calling services', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-reach-migrate-'));
    try {
      const before = MIGRATIONS.findIndex(sql => sql.includes('CREATE TABLE call_services'));
      const db = openDatabase(join(dir, 'tenant.db'), MIGRATIONS.slice(0, before));
      db.run("INSERT INTO contacts (phone, name, saved, created_at, updated_at) VALUES ('+919876500001', 'Asha', 1, '2026-09-01', '2026-09-01')");
      db.run("INSERT INTO call_devices (user_id, name, token_hash, session_version, since, created_at) VALUES (7, 'Galaxy', 'h', 1, '2026-09-01', '2026-09-01')");
      db.run(
        `INSERT INTO calls (device_id, user_id, contact_id, phone, direction, started_at, duration, recording_status, recording_file, recording_mime, recording_size, created_at)
         VALUES (1, 7, 1, '+919876500001', 'outgoing', '2026-09-02T10:00:00.000Z', 61, 'saved', 'c1.m4a', 'audio/mp4', 1234, '2026-09-02')`,
      );
      db.migrate(MIGRATIONS);
      expect(db.get('SELECT * FROM calls')).toMatchObject({
        id: 1,
        device_id: 1,
        user_id: 7,
        contact_id: 1,
        duration: 61,
        recording_status: 'saved',
        recording_file: 'c1.m4a',
        service_id: null,
        external_id: null,
      });
      // The same rules still hold: one call per person, number and time.
      expect(() => db.run("INSERT INTO calls (device_id, user_id, phone, direction, started_at, created_at) VALUES (1, 7, '+919876500001', 'outgoing', '2026-09-02T10:00:00.000Z', 'x')")).toThrow();
      expect(db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'calls'").map(r => r.name)).toEqual(
        expect.arrayContaining(['calls_contact', 'calls_user', 'calls_started', 'calls_external']),
      );
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('calling service helpers', () => {
  it('only downloads from public https addresses', async () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe']) {
      expect(isPublicAddress(address), address).toBe(false);
    }
    for (const address of ['13.235.1.1', '8.8.8.8', '2404:6800:4009:80b::200e']) expect(isPublicAddress(address), address).toBe(true);
    const options = { maxBytes: 1024, timeoutMs: 2000 };
    await expect(downloadPublic('http://example.com/a.mp3', options)).rejects.toThrow(UnsafeLinkError);
    await expect(downloadPublic('https://169.254.169.254/latest/meta-data', options)).rejects.toThrow('private address');
    await expect(downloadPublic('https://[::1]/a.mp3', options)).rejects.toThrow('private address');
    await expect(downloadPublic('https://example.com:8443/a.mp3', options)).rejects.toThrow('standard https port');
    await expect(downloadPublic('https://user:pass@example.com/a.mp3', options)).rejects.toThrow('user name or password');
    await expect(downloadPublic('https://localhost/a.mp3', options)).rejects.toThrow(UnsafeLinkError);
    // A name that resolves to this machine is refused at the moment of connecting (so a name that
    // changes what it points to between the check and the download can't get in either).
    const refused = await new Promise<Error | null>(resolve => publicOnlyLookup('localhost', { all: true }, error => resolve(error)));
    expect(refused).toBeInstanceOf(UnsafeLinkError);
  });

  it('reads call times written in different ways', () => {
    expect(parseCallTime('2026-09-25T05:50:00Z', 'Asia/Kolkata')).toBe('2026-09-25T05:50:00.000Z');
    expect(parseCallTime('2026-09-25 11:20:00', 'Asia/Kolkata')).toBe('2026-09-25T05:50:00.000Z');
    expect(parseCallTime('25-09-2026 11:20', 'Asia/Kolkata')).toBe('2026-09-25T05:50:00.000Z');
    expect(parseCallTime(1790315400, 'Asia/Kolkata')).toBe(new Date(1790315400 * 1000).toISOString());
    expect(parseCallTime('1790315400000', 'Asia/Kolkata')).toBe(new Date(1790315400000).toISOString());
    expect(parseCallTime('yesterday', 'Asia/Kolkata')).toBeNull();
  });

  it('ignores Superfone events that are not calls', () => {
    expect(parseSuperfone({ event: 'TASK_CREATE' }, 'Asia/Kolkata', '2026-09-25T06:00:00.000Z').kind).toBe('ignored');
    expect(parseSuperfone({ event: 'CDR_SUMMARY_READY', cdr_uuid: 'x' }, 'Asia/Kolkata', '2026-09-25T06:00:00.000Z').kind).toBe('ignored');
    expect(parseSuperfone({ event: 'ALL_CALLS', cdr_call_type: 'OUTBOUND' }, 'Asia/Kolkata', '2026-09-25T06:00:00.000Z')).toMatchObject({ kind: 'unreadable' });
  });
});
