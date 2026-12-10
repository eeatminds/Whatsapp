import { useState } from 'react';
import type { Session } from '../api';
import { Button, Callout, Card, Modal } from './ui';
import { IconCopy, IconLink } from './icons';
import { formatNumber } from '../format';

/**
 * Where a business pays Meta for messages from its official numbers, explained step by step for
 * people who have never opened Meta's billing pages. WA Reach can't read the balance (Meta offers
 * no API for it), so this shows the way there and which account to pick.
 */

export const META_BILLING_URL = 'https://business.facebook.com/billing_hub/accounts/';
const META_PRICES = 'https://developers.facebook.com/docs/whatsapp/pricing';

/**
 * A rough price to give people a feel for the cost: Meta's India marketing rate is about ₹0.86 per
 * delivered message, about ₹1 with 18% GST. Meta sets and changes the real price.
 */
export const ROUGH_MARKETING_PRICE = 1;

export interface MessagingAccount {
  /** Meta's id for the WhatsApp Business Account, called "Messaging account" in its billing pages. */
  id: string;
  /** The display names Meta has for the numbers in it, to help spot the right row. */
  names: string[];
  /** The numbers in WA Reach that bill to this account, e.g. "Main line (+91 91087 66677)". */
  numbers: string[];
}

/** The Messaging accounts behind the business's official numbers, one per account. */
export function messagingAccounts(sessions: Session[] | undefined): MessagingAccount[] {
  const accounts = new Map<string, MessagingAccount>();
  for (const s of sessions ?? []) {
    if (s.channel !== 'official' || !s.official?.wabaId) continue;
    const account = accounts.get(s.official.wabaId) ?? { id: s.official.wabaId, names: [], numbers: [] };
    if (s.pushName && !account.names.includes(s.pushName)) account.names.push(s.pushName);
    account.numbers.push(s.phone ? `${s.name} (+${s.phone})` : s.name);
    accounts.set(account.id, account);
  }
  return [...accounts.values()];
}

function CopyId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="row" style={{ gap: 6, display: 'inline-flex' }}>
      <code>{id}</code>
      <Button
        size="sm"
        variant="ghost"
        icon={<IconCopy size={14} />}
        aria-label={`Copy ${id}`}
        onClick={() => {
          void navigator.clipboard?.writeText(id);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? 'Copied' : undefined}
      </Button>
    </span>
  );
}

function OpenBilling() {
  return (
    <a className="btn primary" href={META_BILLING_URL} target="_blank" rel="noopener noreferrer">
      <IconLink size={16} /> Open Meta billing
    </a>
  );
}

/** The step-by-step guide itself, used on Account & billing, the numbers page and campaign review. */
export function MetaBillingGuide({ accounts }: { accounts: MessagingAccount[] }) {
  const one = accounts.length === 1 ? accounts[0] : null;
  return (
    <div className="stack meta-billing">
      <p className="secondary" style={{ margin: 0 }}>
        Meta charges for campaign and follow-up messages sent from your official number. You add this money <strong>in Meta</strong>, not in WA Reach.
      </p>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Message</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Offers and campaigns (marketing templates)</td>
              <td>About ₹{ROUGH_MARKETING_PRICE} each, GST included</td>
            </tr>
            <tr>
              <td>Updates like order or booking messages (utility templates)</td>
              <td>Much less</td>
            </tr>
            <tr>
              <td>Your replies within 24 hours of a customer's message</td>
              <td>Free</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="hint" style={{ margin: 0 }}>
        Meta sets and changes the exact prices: see{' '}
        <a href={META_PRICES} target="_blank" rel="noopener noreferrer">
          Meta's price list
        </a>
        . Numbers linked by QR code don't cost anything per message.
      </p>

      {accounts.length > 0 && (
        <div className="meta-billing-accounts">
          <strong>{one ? 'Your account in Meta' : 'Your accounts in Meta'}</strong>
          {accounts.map(a => (
            <dl key={a.id} className="kv small" style={{ marginTop: 6 }}>
              <dt>Messaging account ID</dt>
              <dd>
                <CopyId id={a.id} />
              </dd>
              {a.names.length > 0 && (
                <>
                  <dt>Name in Meta</dt>
                  <dd>{a.names.join(', ')}</dd>
                </>
              )}
              <dt>Pays for</dt>
              <dd>{a.numbers.join(', ')}</dd>
            </dl>
          ))}
        </div>
      )}

      <ol className="setup-steps">
        <li>
          Click <strong>Open Meta billing</strong> below. It opens Meta's <strong>Billing &amp; payments</strong> page. Check your business is selected at the top.
        </li>
        <li>
          Click the <strong>Messaging accounts</strong> tab.{' '}
          <span className="warn-text">
            Not <strong>Ad accounts</strong>: money there is only for Facebook and Instagram ads and can't pay for WhatsApp.
          </span>
        </li>
        <li>
          Find {one ? 'the account' : 'your account'} with the ID {one ? <code>{one.id}</code> : 'shown above'}
          {one && one.names.length > 0 ? ` (named ${one.names[0]})` : ''} and look at <strong>How you'll pay</strong>.
        </li>
      </ol>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>If you see</th>
              <th>What it means and what to do</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <strong>Available funds</strong> and an <strong>Add funds</strong> button
              </td>
              <td>
                You pay in advance. Click <strong>Add funds</strong>, type the amount and pay with <strong>UPI</strong>. Your balance shows there as Available funds.
              </td>
            </tr>
            <tr>
              <td>A card (Visa, Mastercard or RuPay ••••)</td>
              <td>Meta charges this card for what you send, so there's nothing to add. Make sure the card allows online payments.</td>
            </tr>
            <tr>
              <td>
                <strong>Add payment method</strong>, or nothing
              </td>
              <td>
                Not set up yet. Choose <strong>Add funds with UPI</strong> to pay in advance, or add a card. <strong>Meta doesn't let you change this choice later.</strong>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <Callout tone="warn">
        <strong>Good to know</strong>
        <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
          <li>Money can't be moved between Meta accounts, so add it to the account above.</li>
          <li>
            <strong>Payment configurations</strong> in WhatsApp Manager is for collecting money from customers, not for paying Meta.
          </li>
          <li>
            If the money runs out, Meta stops your messages and WA Reach shows a payment problem. Add money, then click <strong>Check connection</strong> on the WhatsApp numbers page.
          </li>
          <li>WA Reach can't see your balance, because Meta doesn't allow it. Check it in Meta under Available funds.</li>
        </ul>
      </Callout>

      <div>
        <OpenBilling />
      </div>
    </div>
  );
}

/** The guide as a card, for Account & billing. */
export function MetaBillingCard({ accounts }: { accounts: MessagingAccount[] }) {
  return (
    <Card title="Money for WhatsApp messages (Meta)" subtitle="Where to add money for campaigns from your official WhatsApp number.">
      <MetaBillingGuide accounts={accounts} />
    </Card>
  );
}

/** A small button that opens the guide in a window. */
export function MetaBillingButton({ accounts, label = 'How to add money' }: { accounts: MessagingAccount[]; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="link-button" onClick={() => setOpen(true)}>
        {label}
      </button>
      {open && (
        <Modal title="Money for WhatsApp messages (Meta)" onClose={() => setOpen(false)} wide footer={<Button onClick={() => setOpen(false)}>Close</Button>}>
          <MetaBillingGuide accounts={accounts} />
        </Modal>
      )}
    </>
  );
}

/** The rough cost of sending a marketing template to this many people, worded for the review step. */
export function roughCost(people: number): string {
  return `about ₹${formatNumber(Math.ceil(people * ROUGH_MARKETING_PRICE))}`;
}
