import { prisma } from '../../src/db.js';
import { Roles } from '../../src/constants/roles.js';
import { createTrainerWithToken } from './admin-users.js';
import { provisionTrainerPlan } from './platform-plan.js';

const DEFAULT_TIER = 'DIAMOND';

/**
 * Creates a trainer that also holds the admin role and returns { userId, trainerId, accessToken, email }.
 *
 * @param {object} app - Fastify instance.
 * @param {{ tier?: 'FREE'|'STARTER'|'PRO'|'DIAMOND'|'BETA' }} [options] - platform tier provisioned for the trainer (DIAMOND by default).
 */
export async function createAdminTrainerWithToken(app, { tier = DEFAULT_TIER } = {}) {
  const { userId, trainerId, email } = await createTrainerWithToken(app);
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { roles: true, status: true } });
  const roles = Array.from(new Set([...user.roles, Roles.TRAINER, Roles.ADMIN]));
  await prisma.user.update({ where: { id: userId }, data: { roles } });
  await provisionTrainerPlan(trainerId, tier);
  const accessToken = app.jwt.sign({ sub: userId, email, roles, status: user.status });
  return { userId, trainerId, accessToken, email };
}
