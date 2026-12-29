const UNIQUE_VIOLATION_CODE = 'P2002';

// Relation include that loads the email recipient of a subscription row.
export const WITH_RECIPIENT = Object.freeze({
  trainer: { select: { user: { select: { email: true, firstName: true, deletedAt: true } } } },
});

// Records that an email was sent; answers false when the same trainer, event and reference were already recorded.
async function claimNotification(prisma, notification) {
  try {
    await prisma.platformBillingNotification.create({ data: notification });
    return true;
  } catch (error) {
    if (error?.code === UNIQUE_VIOLATION_CODE) return false;
    throw error;
  }
}

/**
 * Sends one billing email at most once per trainer, event and reference; a failed send frees the claim for the next try.
 * @param {object} prisma
 * @param {{ logger: object }} context
 * @param {object} subscription - row loaded with WITH_RECIPIENT
 * @param {{ event: string, reference: string, send: (recipient: { to: string, firstName: string }) => Promise<void> }} notification
 * @returns {Promise<boolean>} whether the email went out now
 */
export async function notifyOnce(prisma, context, subscription, { event, reference, send }) {
  const user = subscription.trainer?.user;
  if (!user?.email || user.deletedAt) return false;
  const notification = { trainerId: subscription.trainerId, event, reference };
  if (!(await claimNotification(prisma, notification))) return false;
  try {
    await send({ to: user.email, firstName: user.firstName });
    return true;
  } catch (err) {
    context.logger.error({ err, trainerId: subscription.trainerId, event }, '[platform-billing] email failed; it will be retried');
    await prisma.platformBillingNotification.deleteMany({ where: notification });
    return false;
  }
}
