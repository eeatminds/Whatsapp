import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestEnv, type TestEnv } from './helpers.js';
import { isMetaExampleUrl } from '../server/meta/client.js';

const PHONE_ID = '1098765432101';
const WABA = '2098765432101';
const TOKEN = 'EAAG' + 'x'.repeat(60);
const SECRET = 'abcdef0123456789abcdef0123456789';
const NUMBER = `official-${PHONE_ID}`;
const PHOTO_LINK = 'https://scontent.whatsapp.net/v/t61.29466-34/tiles.jpg?oe=1';
const BROKEN_LINK = 'https://scontent.whatsapp.net/v/t61.29466-34/gone.jpg?oe=1';
// The first bytes of a JPEG file: enough for the media library, which does not decode images.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 7)]);

let env: TestEnv;

const photoTemplate = (name: string, link: string) => ({
  id: `meta-${name}`,
  name,
  language: 'en',
  status: 'APPROVED',
  category: 'MARKETING',
  components: [
    { type: 'HEADER', format: 'IMAGE', example: { header_handle: [link] } },
    { type: 'BODY', text: 'Hi {{1}}, new tiles are in!', example: { body_text: [['Ravi']] } },
  ],
});

beforeEach(async () => {
  env = await createTestEnv();
  env.meta.addNumber({ id: PHONE_ID, wabaId: WABA, token: TOKEN });
  // Templates made in Meta's own tools: Meta lists the example photo only as a link on its servers.
  env.meta.templatesByWaba.set(WABA, [photoTemplate('tiles_offer', PHOTO_LINK), photoTemplate('broken_example', BROKEN_LINK)]);
  // Meta's content servers send a generic type; the file's first bytes say it is a JPEG.
  env.meta.examples.set(PHOTO_LINK, { data: JPEG, mimetype: 'application/octet-stream' });
});
afterEach(async () => {
  await env.close();
});

async function connect() {
  const res = await env.api('POST', '/api/official/numbers', { name: 'Main line', phoneNumberId: PHONE_ID, wabaId: WABA, accessToken: TOKEN, appSecret: SECRET });
  expect(res.status).toBe(201);
}

const templates = async () =>
  (await env.api('GET', `/api/official/numbers/${NUMBER}/templates`)).body.items as Array<{ name: string; exampleMedia: { header: number | null } | null }>;

describe("a template's own photo", () => {
  it('is copied once from Meta, so templates made in Meta have it too', async () => {
    await connect();
    const tiles = (await templates()).find(t => t.name === 'tiles_offer')!;
    expect(tiles.exampleMedia?.header).toEqual(expect.any(Number));
    const media = (await env.api('GET', '/api/media')).body as Array<{ id: number; filename: string; mimetype: string }>;
    expect(media.find(m => m.id === tiles.exampleMedia!.header)).toMatchObject({ filename: 'Template tiles_offer.jpg', mimetype: 'image/jpeg' });

    // A link Meta no longer serves leaves no photo, and is tried again on the next sync.
    expect((await templates()).find(t => t.name === 'broken_example')!.exampleMedia?.header ?? null).toBeNull();
    const before = env.meta.downloads.length;
    await env.api('POST', `/api/official/numbers/${NUMBER}/sync-templates`, {});
    expect(env.meta.downloads.slice(before)).toEqual([BROKEN_LINK]);
  });

  it('is sent when a campaign chooses no photo, and shows in the inbox', async () => {
    await connect();
    await env.api('POST', '/api/contacts', { phone: '+919876500001', name: 'Asha Rao' });
    const campaign = await env.api('POST', '/api/campaigns', {
      name: 'New tiles',
      sessionId: NUMBER,
      audience: { type: 'all' },
      variants: [{ key: 'A', template: { name: 'tiles_offer', language: 'en', params: { 'body:1': '{{first_name|there}}' } } }],
      options: { perMinute: 60 },
    });
    expect(campaign.status).toBe(201);
    expect((await env.api('POST', `/api/campaigns/${campaign.body.id}/launch`, {})).status).toBe(200);
    await env.run(30, 1000);

    expect(env.meta.sent).toHaveLength(1);
    const header = env.meta.sent[0].message.template.components[0];
    expect(header).toEqual({ type: 'header', parameters: [{ type: 'image', image: { id: expect.any(String) } }] });
    expect(env.meta.uploads[0]).toMatchObject({ filename: 'Template tiles_offer.jpg', mimetype: 'image/jpeg' });

    const photo = (await templates()).find(t => t.name === 'tiles_offer')!.exampleMedia!.header;
    const logged = env.core.db.get<{ media_id: number | null }>("SELECT media_id FROM messages WHERE source_type = 'campaign'");
    expect(logged!.media_id).toBe(photo);
  });

  it('still has to be chosen when the template has none', async () => {
    await connect();
    await env.api('POST', '/api/contacts', { phone: '+919876500001', name: 'Asha Rao' });
    const campaign = await env.api('POST', '/api/campaigns', {
      name: 'No photo',
      sessionId: NUMBER,
      audience: { type: 'all' },
      variants: [{ key: 'A', template: { name: 'broken_example', language: 'en', params: { 'body:1': 'there' } } }],
    });
    const launched = await env.api('POST', `/api/campaigns/${campaign.body.id}/launch`, {});
    expect(launched.status).toBe(400);
    expect(launched.body.error).toMatch(/needs a header image/);
  });

  it('is only ever downloaded from Meta over https', () => {
    expect(isMetaExampleUrl(PHOTO_LINK)).toBe(true);
    expect(isMetaExampleUrl('https://scontent-bom1-1.xx.fbcdn.net/v/photo.jpg')).toBe(true);
    expect(isMetaExampleUrl('http://scontent.whatsapp.net/photo.jpg')).toBe(false);
    expect(isMetaExampleUrl('https://whatsapp.net.example.com/photo.jpg')).toBe(false);
    expect(isMetaExampleUrl('https://169.254.169.254/latest')).toBe(false);
    expect(isMetaExampleUrl('not a link')).toBe(false);
  });
});
