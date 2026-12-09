import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import emailHandler from '../../src/config/email-handler.js';
import { LIST_PRICES } from '../helpers/platform-billing-fixtures.js';

const BRAND = 'Teufit';
const RECIPIENT = 'trainer@example.com';
const FIRST_NAME = 'Bia';
const AMOUNT = LIST_PRICES.PRO.monthly;
const AMOUNT_IN_BRL = /R\$\s?79,90/;
const THOUSANDS_AMOUNT = LIST_PRICES.DIAMOND.yearly;
const THOUSANDS_AMOUNT_IN_BRL = /R\$\s?1\.499,00/;
const DUE_DATE = '2027-01-05';
const DUE_DATE_PT_BR = '05/01/2027';
const INVOICE_URL = 'https://sandbox.asaas.com/i/pix_reminder_renewal';
const PIX_REMINDERS = [['sendPlatformPixChargeAvailableEmail'], ['sendPlatformPixChargeDueSoonEmail']];

// Arguments of a Pix reminder; the trainer's name goes under both `firstName` (the other billing emails) and `name` (the brief).
function reminderArgs({ firstName = FIRST_NAME, ...overrides } = {}) {
  return { to: RECIPIENT, firstName, name: firstName, amount: AMOUNT, dueDate: DUE_DATE, invoiceUrl: INVOICE_URL, ...overrides };
}

describe('Pix reminder emails of src/config/email-handler.js', () => {
  let send;
  let originalClient;

  const lastEmail = () => send.mock.calls.at(-1)[0];

  beforeEach(() => {
    originalClient = emailHandler.resendClient;
    send = vi.fn().mockResolvedValue({ id: 'email-1' });
    emailHandler.resendClient = { emails: { send } };
  });

  afterEach(() => {
    emailHandler.resendClient = originalClient;
  });

  describe.each(PIX_REMINDERS)('%s', (method) => {
    it('should exist on the email handler', () => {
      expect(emailHandler[method]).toEqual(expect.any(Function));
    });

    it('should send exactly one email to the trainer through Resend', async () => {
      await emailHandler[method](reminderArgs());

      expect(send).toHaveBeenCalledOnce();
      expect(lastEmail().to).toBe(RECIPIENT);
    });

    it('should carry the Teufit brand in the subject and greet the trainer by name', async () => {
      await emailHandler[method](reminderArgs());

      expect(lastEmail().subject).toContain(BRAND);
      expect(lastEmail().html).toContain(FIRST_NAME);
    });

    it('should state the amount in reais', async () => {
      await emailHandler[method](reminderArgs());

      expect(lastEmail().html).toMatch(AMOUNT_IN_BRL);
    });

    it('should state an amount over a thousand reais with the pt-BR separators', async () => {
      await emailHandler[method](reminderArgs({ amount: THOUSANDS_AMOUNT }));

      expect(lastEmail().html).toMatch(THOUSANDS_AMOUNT_IN_BRL);
    });

    it('should state the due date as dd/mm/aaaa', async () => {
      await emailHandler[method](reminderArgs());

      expect(lastEmail().html).toContain(DUE_DATE_PT_BR);
      expect(lastEmail().html).not.toContain(DUE_DATE);
    });

    it('should link to the invoice of the charge', async () => {
      await emailHandler[method](reminderArgs());

      expect(lastEmail().html).toContain(`href="${INVOICE_URL}"`);
    });

    it('should be written in Portuguese', async () => {
      await emailHandler[method](reminderArgs());

      expect(lastEmail().html).toContain('lang="pt-BR"');
      expect(`${lastEmail().subject} ${lastEmail().html}`).toMatch(/Pix/);
    });

    it('should HTML-escape the name', async () => {
      await emailHandler[method](reminderArgs({ firstName: '<b>Bia</b>' }));

      expect(lastEmail().html).not.toContain('<b>Bia</b>');
    });

    it('should be a resolved no-op when no email client is configured', async () => {
      emailHandler.resendClient = null;

      await expect(emailHandler[method](reminderArgs())).resolves.toBeUndefined();
    });
  });

  it('should give the two reminders different subjects', async () => {
    await emailHandler.sendPlatformPixChargeAvailableEmail(reminderArgs());
    const availableSubject = lastEmail().subject;
    await emailHandler.sendPlatformPixChargeDueSoonEmail(reminderArgs());

    expect(lastEmail().subject).not.toBe(availableSubject);
  });
});
