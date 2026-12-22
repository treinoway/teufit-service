/**
 * FCM device tokens of the app users: one row per device, moved to whoever logs in on it (GAM-34 to GAM-36).
 */

/**
 * Stores the device token for the user; a token already stored moves to this user (the device changed owner).
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} userId
 * @param {{ token: string, platform: string }} device - platform is one of PushPlatform
 * @param {Date} [now]
 * @returns {Promise<object>} the stored row
 */
export async function registerToken(prisma, userId, { token, platform }, now = new Date()) {
  return prisma.pushToken.upsert({
    where: { token },
    create: { userId, token, platform, lastSeenAt: now },
    update: { userId, platform, lastSeenAt: now },
  });
}

/**
 * Deletes the device token of the user on logout; a token of another user is left alone.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} userId
 * @param {string} token
 * @returns {Promise<void>}
 */
export async function removeToken(prisma, userId, token) {
  await prisma.pushToken.deleteMany({ where: { userId, token } });
}

/**
 * Device tokens of the users, grouped by user; users without a token are absent.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string[]} userIds
 * @returns {Promise<Map<string, string[]>>}
 */
export async function tokensFor(prisma, userIds) {
  const rows = await prisma.pushToken.findMany({ where: { userId: { in: userIds } }, select: { userId: true, token: true } });
  const byUser = new Map();
  for (const { userId, token } of rows) byUser.set(userId, [...(byUser.get(userId) ?? []), token]);
  return byUser;
}

/**
 * Deletes a token FCM refused as invalid (GAM-36).
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} token
 * @returns {Promise<void>}
 */
export async function deleteInvalid(prisma, token) {
  await prisma.pushToken.deleteMany({ where: { token } });
}
