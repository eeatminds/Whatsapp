import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers.js';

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
    return { status: res.statusCode, body: JSON.parse(res.body) };
  };
}

describe('extra columns on the Leads page', () => {
  it("shows the business's chosen fields to everyone, callers too, and follows renames", async () => {
    const admin = as(await login(env.owner.email, env.owner.password));
    const ram = (await admin('POST', '/api/account/users', { email: 'ram@shop.example', name: 'Ramgopal', role: 'caller' })).body;
    const asha = (await env.api('POST', '/api/contacts', { phone: '+91 98765 00001', name: 'Asha', attributes: { course_interested: 'NEET Repeaters', city: 'Mysuru' } })).body
      .contact.id;
    await admin('POST', '/api/leads/assign', { ids: [asha], userId: ram.user.id });

    // Nothing extra until the business chooses.
    expect((await admin('GET', '/api/leads/report')).body.columns).toEqual([]);
    expect((await admin('PUT', '/api/settings', { leadColumns: ['course_interested', 'city'] })).status).toBe(200);
    expect((await admin('PUT', '/api/settings', { leadColumns: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })).status).toBe(400);
    expect((await admin('PUT', '/api/settings', { leadColumns: ['Not a field!'] })).status).toBe(400);

    // The caller sees the same columns, and the values on their own leads.
    const caller = as(await login('ram@shop.example', ram.password));
    expect((await caller('GET', '/api/leads/report')).body.columns).toEqual(['course_interested', 'city']);
    expect((await caller('GET', '/api/contacts')).body.items[0].attributes).toMatchObject({ course_interested: 'NEET Repeaters' });
    // Only the business chooses them.
    expect((await caller('PUT', '/api/settings', { leadColumns: [] })).status).toBe(403);

    // Renaming a field keeps its column; deleting it removes the column.
    await admin('POST', '/api/contacts/fields/rename', { from: 'course_interested', to: 'Course' });
    expect((await caller('GET', '/api/leads/report')).body.columns).toEqual(['course', 'city']);
    await admin('POST', '/api/contacts/fields/delete', { key: 'city' });
    expect((await admin('GET', '/api/leads/report')).body.columns).toEqual(['course']);
  });
});
