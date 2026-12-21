import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import emailHandler from '../../src/config/email-handler.js';
import config from '../../config/index.js';

const BRAND = 'Teufit';
const RECIPIENT = 'trainer@example.com';
const FIRST_NAME = 'Bia';
const SUBSCRIPTION_PATH = '/assinatura';
const BILLING_EMAILS = [
  ['sendPlatformTrialEndingEmail', { daysLeft: 3 }],
  ['sendPlatformBetaEndingEmail', { daysLeft: 14 }],
  ['sendPlatformPaymentFailedEmail', {}],
  ['sendPlatformPlanDowngradedEmail', {}],
];

describe('platform billing emails', () => {
  let send;
  let originalClient;

  const sendEmail = (method, extra = {}) => emailHandler[method]({ to: RECIPIENT, firstName: FIRST_NAME, ...extra });

  beforeEach(() => {
    originalClient = emailHandler.resendClient;
    send = vi.fn().mockResolvedValue({ id: 'email-1' });
    emailHandler.resendClient = { emails: { send } };
  });

  afterEach(() => {
    emailHandler.resendClient = originalClient;
  });

  describe.each(BILLING_EMAILS)('%s', (method, extra) => {
    it('should send exactly one email to the trainer through Resend', async () => {
      await sendEmail(method, extra);

      expect(send).toHaveBeenCalledOnce();
      expect(send.mock.calls[0][0].to).toBe(RECIPIENT);
    });

    it('should carry the Teufit brand in the subject and greet the trainer by name', async () => {
      await sendEmail(method, extra);

      const { subject, html } = send.mock.calls[0][0];
      expect(subject).toContain(BRAND);
      expect(html).toContain(FIRST_NAME);
    });

    it('should link to the subscription page of the web app', async () => {
      await sendEmail(method, extra);

      expect(send.mock.calls[0][0].html).toContain(`${config.web.baseUrl}${SUBSCRIPTION_PATH}`);
    });

    it('should HTML-escape the first name', async () => {
      await sendEmail(method, { ...extra, firstName: '<b>Bia</b>' });

      expect(send.mock.calls[0][0].html).not.toContain('<b>Bia</b>');
    });

    it('should be a resolved no-op when no email client is configured', async () => {
      emailHandler.resendClient = null;

      await expect(sendEmail(method, extra)).resolves.toBeUndefined();
    });
  });

  it.each([
    ['sendPlatformTrialEndingEmail', 7],
    ['sendPlatformBetaEndingEmail', 45],
  ])('should state the days left in %s', async (method, daysLeft) => {
    await sendEmail(method, { daysLeft });

    expect(send.mock.calls[0][0].html).toContain(String(daysLeft));
  });
});
