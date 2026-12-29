import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import emailHandler from '../../src/config/email-handler.js';

const TO = 'ana@example.com';
const RECIPIENT = Object.freeze({ to: TO, studentName: 'Ana', trainerName: 'Rafael Silva' });
const REPLY_TEXT = 'Vamos subir a carga do agachamento';

describe('student feedback reply e-mail', () => {
  let send;
  let originalClient;

  async function emailOf(payload = RECIPIENT) {
    await emailHandler.sendStudentFeedbackReplyEmail(payload);
    return send.mock.calls[0][0];
  }

  beforeEach(() => {
    originalClient = emailHandler.resendClient;
    send = vi.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null });
    emailHandler.resendClient = { emails: { send } };
  });

  afterEach(() => {
    emailHandler.resendClient = originalClient;
  });

  it('sends one e-mail to the student naming both people', async () => {
    const email = await emailOf();

    expect(send).toHaveBeenCalledTimes(1);
    expect(email.to).toBe(TO);
    expect(email.subject).toMatch(/\S/);
    expect(email.html).toContain('Ana');
    expect(email.html).toContain('Rafael Silva');
  });

  it('asks to open the app updated to the latest version', async () => {
    const { html } = await emailOf();

    expect(html).toMatch(/app Teufit/i);
    expect(html).toMatch(/atualiz/i);
  });

  it('never carries the reply text, even when the caller passes it', async () => {
    const email = await emailOf({ ...RECIPIENT, text: REPLY_TEXT });

    expect(JSON.stringify(email)).not.toContain(REPLY_TEXT);
  });

  it('escapes the names in the body and strips line breaks from the subject', async () => {
    const email = await emailOf({ to: TO, studentName: '<b>Ana</b>', trainerName: 'Rafa\r\nBcc: x@example.com <script>' });

    expect(email.subject).not.toMatch(/[\r\n]/);
    expect(email.html).not.toContain('<b>Ana</b>');
    expect(email.html).not.toContain('<script>');
  });

  it('writes no empty name when the names are missing', async () => {
    const email = await emailOf({ to: TO, studentName: null, trainerName: '' });

    expect(`${email.subject} ${email.html}`).toMatch(/treinador/i);
    expect(`${email.subject} ${email.html}`).not.toMatch(/\b(null|undefined)\b/);
  });

  it('does nothing without a configured client', async () => {
    emailHandler.resendClient = null;

    await expect(emailHandler.sendStudentFeedbackReplyEmail(RECIPIENT)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});
