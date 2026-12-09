import s3BucketHandler from '../config/s3-bucket-handler.js';
import { NotFoundAppError } from '../errors/app-error.js';
import { computeAge, toNumber } from '../helpers/nutrition-sheet.js';
import { hasPendingChanges } from '../helpers/nutrition-plan-view.js';
import { loadAdherenceByPatient } from './nutrition-adherence-service.js';
import { buildProfessionalAssignmentLockKey } from '../helpers/subscription-owner-helpers.js';
import { resolveOwnerRows } from './professional-owner-service.js';
import { cancelSubscriptionsAfterUnlink, UnlinkedProfessional } from './unlink-billing-service.js';
import { normalizeEmail, withEffectiveStatus } from './patient-invite-service.js';
import {
  PlanStatus,
  PatientLinkStatus,
  PatientStatus,
  PatientInviteStatus,
  NutritionErrorCode,
  NutritionMessageCode,
} from '../constants/nutrition.js';

// Builds the patient-not-found error.
function patientNotFoundError() {
  return new NotFoundAppError({
    error: NutritionErrorCode.PATIENT_NOT_FOUND,
    messageCode: NutritionMessageCode.PATIENT_NOT_FOUND,
    message: 'Patient not found.',
  });
}

/**
 * Active nutritionist-patient link or 404 nutrition.patient.notFound.
 */
export async function requirePatientLink(prisma, { nutritionistId, patientId }) {
  const link = await prisma.nutritionistPatient.findUnique({
    where: { nutritionistId_patientId: { nutritionistId, patientId } },
  });
  if (!link || link.deletedAt) throw patientNotFoundError();
  return link;
}

const PLAN_SUMMARY_SELECT = Object.freeze({
  id: true,
  status: true,
  publishedAt: true,
  hasUnpublishedChanges: true,
});
const PATIENT_STATUS_BY_INVITE_STATUS = Object.freeze({
  [PatientInviteStatus.PENDING]: PatientStatus.INVITED,
  [PatientInviteStatus.DECLINED]: PatientStatus.DECLINED,
});
const NO_PATIENT_STATUS = Object.freeze({ status: PatientStatus.NONE, invite: null, plan: null });

// Plan summary shown in the patient row.
function toPlanSummary(plan) {
  if (!plan) return null;
  return {
    id: plan.id,
    status: plan.status,
    publishedAt: plan.publishedAt ? plan.publishedAt.toISOString() : null,
    hasUnpublishedChanges: hasPendingChanges(plan),
  };
}

// Adherence summary shown in the patient row.
function toRowAdherence(adherence) {
  if (!adherence) return null;
  return { done: adherence.mealsDone, expected: adherence.mealsExpected, percent: adherence.percent };
}

// Groups rows by a key into a Map (last row wins).
function indexBy(rows, key) {
  return new Map(rows.map((row) => [row[key], row]));
}

// Loads everything needed to render patient rows in 3 queries.
async function loadRowSources(prisma, { nutritionistId, patientIds }) {
  return Promise.all([
    prisma.user.findMany({
      where: { id: { in: patientIds } },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        avatarUrl: true,
        birthDate: true,
        healthDetail: { select: { weight: true } },
      },
    }),
    prisma.dietProtocol.findMany({
      where: { nutritionistId, assigneeId: { in: patientIds } },
      select: {
        id: true,
        assigneeId: true,
        status: true,
        objective: true,
        publishedAt: true,
        firstPublishedAt: true,
        publishedSnapshot: true,
        hasUnpublishedChanges: true,
      },
    }),
    prisma.patientMetabolicProfile.findMany({
      where: { nutritionistId, patientId: { in: patientIds } },
      select: { patientId: true, weightKg: true },
    }),
  ]);
}

// Assembles one PatientRow.
async function toPatientRow({ link, user, plan, profile, adherence }) {
  return {
    id: user.id,
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    email: user.email,
    avatarUrl: await s3BucketHandler.resolveUrl(user.avatarUrl),
    age: computeAge(user.birthDate),
    weightKg: toNumber(profile?.weightKg) ?? user.healthDetail?.weight ?? null,
    objective: plan ? plan.objective : null,
    plan: toPlanSummary(plan),
    adherence7d: plan?.status === PlanStatus.PUBLISHED ? toRowAdherence(adherence) : null,
    linkedAt: link.createdAt.toISOString(),
  };
}

/**
 * Builds PatientRow objects for links.
 *
 * @returns {Promise<{ rows: object[], adherenceByPatient: Map<string, object> }>}
 */
export async function buildPatientRows(prisma, { nutritionistId, links }) {
  if (links.length === 0) return { rows: [], adherenceByPatient: new Map() };
  const patientIds = links.map((link) => link.patientId);
  const [users, plans, profiles] = await loadRowSources(prisma, { nutritionistId, patientIds });
  const adherenceByPatient = await loadAdherenceByPatient(prisma, plans);
  const userById = indexBy(users, 'id');
  const planByPatient = indexBy(plans, 'assigneeId');
  const profileByPatient = indexBy(profiles, 'patientId');

  const rows = await Promise.all(
    links
      .filter((link) => userById.has(link.patientId))
      .map((link) =>
        toPatientRow({
          link,
          user: userById.get(link.patientId),
          plan: planByPatient.get(link.patientId),
          profile: profileByPatient.get(link.patientId),
          adherence: adherenceByPatient.get(link.patientId),
        }),
      ),
  );
  return { rows, adherenceByPatient };
}

/**
 * Lists the active patients of a nutritionist as PatientRow[].
 */
export async function listPatients(prisma, { nutritionistId }) {
  const links = await prisma.nutritionistPatient.findMany({
    where: { nutritionistId, deletedAt: null, patient: { deletedAt: null } },
    orderBy: { createdAt: 'desc' },
  });
  const { rows } = await buildPatientRows(prisma, { nutritionistId, links });
  return rows;
}

/**
 * One PatientRow (and its adherence) for a linked patient.
 */
export async function getPatientRow(prisma, { nutritionistId, patientId }) {
  const link = await requirePatientLink(prisma, { nutritionistId, patientId });
  const { rows, adherenceByPatient } = await buildPatientRows(prisma, { nutritionistId, links: [link] });
  return { row: rows[0], adherence: adherenceByPatient.get(patientId) ?? null };
}

/**
 * Soft-unlinks a patient and cancels the billing that depended on the link, under the assignment lock.
 */
export async function unlinkPatient(prisma, { nutritionistId, patientId, userId }) {
  const link = await requirePatientLink(prisma, { nutritionistId, patientId });
  const now = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${buildProfessionalAssignmentLockKey(userId, patientId)}))`;
    await tx.nutritionistPatient.update({
      where: { id: link.id },
      data: { deletedAt: now, status: PatientLinkStatus.INACTIVE },
    });
    const owner = { ...(await resolveOwnerRows(tx, userId)), nutritionistId };
    await cancelSubscriptionsAfterUnlink(tx, {
      owner,
      studentId: patientId,
      unlinked: UnlinkedProfessional.NUTRITIONIST,
      now,
    });
  });
}

// Active (not soft-deleted) link between the nutritionist and the user, or null.
async function findActiveLink(prisma, { nutritionistId, patientId }) {
  const link = await prisma.nutritionistPatient.findUnique({
    where: { nutritionistId_patientId: { nutritionistId, patientId } },
  });
  return link && !link.deletedAt ? link : null;
}

// Linked status with the summary of the plan this nutritionist wrote, if any (never creates one).
async function buildLinkedStatus(prisma, { nutritionistId, patientId }) {
  const plan = await prisma.dietProtocol.findFirst({
    where: { nutritionistId, assigneeId: patientId },
    select: PLAN_SUMMARY_SELECT,
  });
  return { status: PatientStatus.LINKED, invite: null, plan: toPlanSummary(plan) };
}

// Latest invite of the nutritionist to the user's email, with its effective status; null when the user is missing.
async function findLatestInvite(prisma, { nutritionistId, patientId }) {
  const user = await prisma.user.findUnique({ where: { id: patientId }, select: { email: true } });
  if (!user?.email) return null;
  const invite = await prisma.patientInvite.findFirst({
    where: { nutritionistId, email: normalizeEmail(user.email) },
    orderBy: { createdAt: 'desc' },
  });
  return invite ? withEffectiveStatus(invite) : null;
}

/**
 * Relation of a user to the nutritionist (linked, invited, declined or none); never exposes the user's data.
 *
 * @returns {Promise<{ status: string, invite: object|null, plan: object|null }>}
 */
export async function getPatientStatus(prisma, { nutritionistId, patientId }) {
  if (await findActiveLink(prisma, { nutritionistId, patientId })) {
    return buildLinkedStatus(prisma, { nutritionistId, patientId });
  }
  const invite = await findLatestInvite(prisma, { nutritionistId, patientId });
  const status = invite ? PATIENT_STATUS_BY_INVITE_STATUS[invite.status] : undefined;
  if (!status) return { ...NO_PATIENT_STATUS };
  return { status, invite, plan: null };
}
