import { MetaError, metaErrorText, type MetaApi, type MetaPhoneNumber, type MetaTemplate } from '../server/meta/client.js';

/** In-memory stand-in for Meta's Graph API, with one valid token per phone number. */
export class FakeMeta implements MetaApi {
  readonly numbers = new Map<string, MetaPhoneNumber & { token: string; wabaId: string }>();
  readonly templatesByWaba = new Map<string, MetaTemplate[]>();
  readonly sent: Array<{ phoneNumberId: string; message: Record<string, any> }> = [];
  readonly uploads: Array<{ phoneNumberId: string; filename: string; mimetype: string }> = [];
  /** Next send fails with this Meta error code. */
  failNext: { code: number; status?: number } | null = null;
  /** Templates submitted for review, as Meta received them. */
  readonly created: Array<{ wabaId: string; template: Record<string, any> }> = [];
  readonly edits: Array<{ templateId: string; changes: Record<string, any> }> = [];
  readonly deleted: Array<{ wabaId: string; name: string; templateId: string | null }> = [];
  readonly samples: Array<{ appId: string; filename: string; mimetype: string; size: number }> = [];
  /** Example files a template was approved with, by link (as Meta's content servers serve them). */
  readonly examples = new Map<string, { data: Buffer; mimetype: string }>();
  readonly downloads: string[] = [];
  /** Next template submission is refused with this message (Meta error 100). */
  rejectNextTemplate: string | null = null;
  private counter = 0;

  addNumber(input: { id: string; wabaId: string; token: string; display?: string; name?: string }): void {
    this.numbers.set(input.id, {
      id: input.id,
      wabaId: input.wabaId,
      token: input.token,
      display_phone_number: input.display ?? '+91 99000 11111',
      verified_name: input.name ?? 'Test Shop',
      quality_rating: 'GREEN',
    });
  }

  private auth(token: string, phoneNumberId: string) {
    const number = this.numbers.get(phoneNumberId);
    if (!number) throw new MetaError(400, 'Unsupported get request (Meta error 100)', 100);
    if (number.token !== token) throw new MetaError(401, 'The access token is invalid or has expired (Meta error 190)', 190);
    return number;
  }

  async phoneNumber(token: string, phoneNumberId: string): Promise<MetaPhoneNumber> {
    const { token: _t, wabaId: _w, ...info } = this.auth(token, phoneNumberId);
    return info;
  }

  async subscribeApp(token: string, wabaId: string): Promise<void> {
    if (![...this.numbers.values()].some(n => n.wabaId === wabaId && n.token === token)) {
      throw new MetaError(400, 'Unsupported post request (Meta error 100)', 100);
    }
  }

  async templates(token: string, wabaId: string): Promise<MetaTemplate[]> {
    await this.subscribeApp(token, wabaId);
    return this.templatesByWaba.get(wabaId) ?? [];
  }

  async send(token: string, phoneNumberId: string, message: Record<string, unknown>): Promise<{ messageId: string }> {
    this.auth(token, phoneNumberId);
    if (this.failNext) {
      const { code, status } = this.failNext;
      this.failNext = null;
      throw new MetaError(status ?? 400, `${metaErrorText(code, 'Meta error')} (Meta error ${code})`, code);
    }
    this.sent.push({ phoneNumberId, message });
    return { messageId: `wamid.${++this.counter}` };
  }

  async createTemplate(token: string, wabaId: string, template: Record<string, any>): Promise<{ id: string; status: string; category?: string }> {
    await this.subscribeApp(token, wabaId);
    if (this.rejectNextTemplate) {
      const message = this.rejectNextTemplate;
      this.rejectNextTemplate = null;
      throw new MetaError(400, `${message} (Meta error 100)`, 100);
    }
    const list = this.templatesByWaba.get(wabaId) ?? [];
    if (list.some(t => t.name === template.name && t.language === template.language)) {
      throw new MetaError(400, 'Content in This Language Already Exists (Meta error 100)', 100);
    }
    const id = String(9_000_000_000 + ++this.counter);
    this.created.push({ wabaId, template });
    list.push({ id, name: template.name, language: template.language, status: 'PENDING', category: String(template.category), components: template.components });
    this.templatesByWaba.set(wabaId, list);
    return { id, status: 'PENDING', category: String(template.category) };
  }

  async editTemplate(token: string, templateId: string, changes: Record<string, any>): Promise<void> {
    const template = [...this.templatesByWaba.values()].flat().find(t => t.id === templateId);
    if (!template) throw new MetaError(400, 'Template not found (Meta error 100)', 100);
    this.edits.push({ templateId, changes });
    template.components = changes.components ?? template.components;
    template.status = 'PENDING';
  }

  async deleteTemplate(token: string, wabaId: string, name: string, templateId?: string | null): Promise<void> {
    await this.subscribeApp(token, wabaId);
    this.deleted.push({ wabaId, name, templateId: templateId ?? null });
    const list = this.templatesByWaba.get(wabaId) ?? [];
    this.templatesByWaba.set(wabaId, list.filter(t => !(t.name === name && (!templateId || t.id === templateId))));
  }

  async appId(token: string): Promise<string> {
    if (![...this.numbers.values()].some(n => n.token === token)) throw new MetaError(401, 'The access token is invalid (Meta error 190)', 190);
    return '777000111';
  }

  async uploadSample(token: string, appId: string, file: { data: Buffer; mimetype: string; filename: string }): Promise<string> {
    this.samples.push({ appId, filename: file.filename, mimetype: file.mimetype, size: file.data.length });
    return `4::sample-${this.samples.length}`;
  }

  async downloadExample(url: string): Promise<{ data: Buffer; mimetype: string }> {
    this.downloads.push(url);
    const file = this.examples.get(url);
    if (!file) throw new MetaError(404, 'Meta did not return the template example (HTTP 404)');
    return file;
  }

  /** Meta finishing a review: what its template list (and webhook) then says. */
  review(wabaId: string, name: string, status: 'APPROVED' | 'REJECTED', rejectedReason?: string): void {
    const template = (this.templatesByWaba.get(wabaId) ?? []).find(t => t.name === name);
    if (!template) throw new Error(`No template ${name}`);
    template.status = status;
    template.rejected_reason = rejectedReason;
  }

  async uploadMedia(token: string, phoneNumberId: string, file: { data: Buffer; mimetype: string; filename: string }): Promise<string> {
    this.auth(token, phoneNumberId);
    this.uploads.push({ phoneNumberId, filename: file.filename, mimetype: file.mimetype });
    return `media.${++this.counter}`;
  }
}
