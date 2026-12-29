import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { CollaboratorArea, CollaboratorLevel, COLLABORATION_HEADER } from '../../src/constants/collaborator.js';
import {
  PaymentStatus,
  ServiceType,
  SubscriptionMessageCode,
  SubscriptionRecurrence,
  SubscriptionStatus,
} from '../../src/constants/subscription.js';
import {
  NOW,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_EMAIL,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STUDENT_ID,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { DIAMOND } = PLATFORM_PLAN_TIERS;
const { FINANCE } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const OK = 200;
const NOT_FOUND = 404;
const UNPROCESSABLE_ENTITY = 422;

const OWNER_NUTRITIONIST_ID = '11111111-3333-4111-8111-111111111111';
const PATIENT_ID = '77777777-1111-4777-8777-777777777777';
const TRAINING_PLAN_ID = 'aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa';
const NUTRITION_PLAN_ID = 'aaaaaaaa-2222-4aaa-8aaa-aaaaaaaaaaaa';
const TRAINING_SUBSCRIPTION_ID = 'bbbbbbbb-1111-4bbb-8bbb-bbbbbbbbbbbb';
const NUTRITION_SUBSCRIPTION_ID = 'bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb';
const TRAINING_OVERDUE_PAYMENT_ID = 'cccccccc-1111-4ccc-8ccc-cccccccccccc';
const TRAINING_PAID_PAYMENT_ID = 'cccccccc-2222-4ccc-8ccc-cccccccccccc';
const NUTRITION_OVERDUE_PAYMENT_ID = 'cccccccc-3333-4ccc-8ccc-cccccccccccc';
const NUTRITION_PAID_PAYMENT_ID = 'cccccccc-4444-4ccc-8ccc-cccccccccccc';

const TRAINING_PRICE = '200.00';
const NUTRITION_PRICE = '150.00';
const BOTH_SIDES_OVERDUE = '350.00';
const MONTH = '2026-12';
const SUBSCRIPTION_START = new Date('2026-10-01T00:00:00.000Z');
const OVERDUE_CYCLE = { cycleIndex: 1, start: '2026-11-01', end: '2026-11-30' };
const PAID_CYCLE = { cycleIndex: 2, start: '2026-12-01', end: '2026-12-31' };
const PAID_AT = new Date('2026-12-05T15:00:00.000Z');

// Builds a billing plan of the owner on the trainer row (training) or on the nutritionist row (nutrition).
function planRow(id, serviceType, price) {
  const onNutritionist = serviceType === ServiceType.NUTRITION;
  return {
    id,
    trainerId: onNutritionist ? null : OWNER_TRAINER_ID,
    nutritionistId: onNutritionist ? OWNER_NUTRITIONIST_ID : null,
    serviceType,
    name: onNutritionist ? 'Acompanhamento nutricional' : 'Consultoria de treino',
    description: null,
    recurrence: SubscriptionRecurrence.MONTHLY,
    price,
    discountPercent: null,
    discountAmount: null,
    billingDay: null,
    deletedAt: null,
  };
}

// Builds an active subscription of a plan for a person, owned by the same row as the plan.
function subscriptionRow(id, plan, studentId) {
  return {
    id,
    trainerId: plan.trainerId,
    nutritionistId: plan.nutritionistId,
    serviceType: plan.serviceType,
    studentId,
    planId: plan.id,
    recurrence: plan.recurrence,
    price: plan.price,
    discountPercent: null,
    discountAmount: null,
    billingDay: null,
    startDate: SUBSCRIPTION_START,
    status: SubscriptionStatus.ACTIVE,
    cancelledAt: null,
    cancellationReason: null,
  };
}

// Builds a payment of one cycle: pending (overdue by now) or paid inside the month.
function paymentRow(id, subscriptionId, amount, cycle, paid) {
  return {
    id,
    subscriptionId,
    cycleIndex: cycle.cycleIndex,
    cycleStartDate: new Date(`${cycle.start}T00:00:00.000Z`),
    cycleEndDate: new Date(`${cycle.end}T00:00:00.000Z`),
    dueDate: new Date(`${cycle.start}T00:00:00.000Z`),
    amount,
    status: paid ? PaymentStatus.PAID : PaymentStatus.PENDING,
    paidAt: paid ? PAID_AT : null,
    voidedAt: null,
    notes: null,
  };
}

// Billing rows of a dual-role owner: one trainer student and one nutrition patient, each with an overdue and a paid cycle.
function billingRows() {
  const trainingPlan = planRow(TRAINING_PLAN_ID, ServiceType.TRAINING, TRAINING_PRICE);
  const nutritionPlan = planRow(NUTRITION_PLAN_ID, ServiceType.NUTRITION, NUTRITION_PRICE);
  return {
    user: [{ id: PATIENT_ID, email: 'paula@example.com', firstName: 'Paula', lastName: 'Lima', roles: [], status: UserStatus.ACTIVE }],
    nutritionist: [{ id: OWNER_NUTRITIONIST_ID, userId: OWNER_USER_ID, deletedAt: null }],
    trainerStudent: [{ trainerId: OWNER_TRAINER_ID, studentId: STUDENT_ID }],
    nutritionistPatient: [{ nutritionistId: OWNER_NUTRITIONIST_ID, patientId: PATIENT_ID, status: 'active', deletedAt: null }],
    subscriptionPlan: [trainingPlan, nutritionPlan],
    studentSubscription: [
      subscriptionRow(TRAINING_SUBSCRIPTION_ID, trainingPlan, STUDENT_ID),
      subscriptionRow(NUTRITION_SUBSCRIPTION_ID, nutritionPlan, PATIENT_ID),
    ],
    subscriptionPayment: [
      paymentRow(TRAINING_OVERDUE_PAYMENT_ID, TRAINING_SUBSCRIPTION_ID, TRAINING_PRICE, OVERDUE_CYCLE, false),
      paymentRow(TRAINING_PAID_PAYMENT_ID, TRAINING_SUBSCRIPTION_ID, TRAINING_PRICE, PAID_CYCLE, true),
      paymentRow(NUTRITION_OVERDUE_PAYMENT_ID, NUTRITION_SUBSCRIPTION_ID, NUTRITION_PRICE, OVERDUE_CYCLE, false),
      paymentRow(NUTRITION_PAID_PAYMENT_ID, NUTRITION_SUBSCRIPTION_ID, NUTRITION_PRICE, PAID_CYCLE, true),
    ],
  };
}

// Sorted ids of a list of rows, so assertions do not depend on the listing order.
function idsOf(items) {
  return items.map((item) => item.id).sort();
}

describe('professional-route + trainer-finance-route: while acting, finance is the owner trainer finance only (no nutritionist rows)', () => {
  let app;

  const tokenFor = (userId, email, roles) => app.jwt.sign({ sub: userId, email, roles, status: UserStatus.ACTIVE });
  const ownerHeaders = () => ({ authorization: `Bearer ${tokenFor(OWNER_USER_ID, OWNER_EMAIL, [Roles.TRAINER, Roles.NUTRITIONIST])}` });
  const actingHeaders = () => ({
    authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, [])}`,
    [COLLABORATION_HEADER]: state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id,
  });
  const call = (headers, method, url, payload) => app.inject({ method, url, headers, payload });
  const seedDualRoleOwner = async (financeLevel) => {
    state.world = seedCollaboratorWorld({
      ownerTier: DIAMOND,
      collaborations: [collaborationRow({ permissions: permissionsWith({ [FINANCE]: financeLevel }) })],
      extra: billingRows(),
    });
    await state.world.prisma.user.update({ where: { id: OWNER_USER_ID }, data: { roles: [Roles.TRAINER, Roles.NUTRITIONIST] } });
  };

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await settle();
    state.world = null;
    vi.useRealTimers();
  });

  describe('collaborator with finance: view acting', () => {
    beforeEach(async () => {
      await seedDualRoleOwner(VIEW);
    });

    it('should total only the trainer overdue debt in GET /professional/finance/summary', async () => {
      const res = await call(actingHeaders(), 'GET', '/professional/finance/summary');

      expect(res.statusCode).toBe(OK);
      expect(res.json()).toEqual({ overdueCount: 1, overdueAmount: TRAINING_PRICE });
    });

    it('should list only trainer payments in GET /professional/finance/overview', async () => {
      const res = await call(actingHeaders(), 'GET', `/professional/finance/overview?month=${MONTH}`);

      expect(res.statusCode).toBe(OK);
      expect(idsOf(res.json().payments)).toEqual([TRAINING_OVERDUE_PAYMENT_ID, TRAINING_PAID_PAYMENT_ID].sort());
    });

    it('should compute the KPIs of GET /professional/finance/overview from trainer payments only', async () => {
      const res = await call(actingHeaders(), 'GET', `/professional/finance/overview?month=${MONTH}`);

      expect(res.json().kpis).toMatchObject({
        receivedAmount: TRAINING_PRICE,
        receivedCount: 1,
        overdueAmount: TRAINING_PRICE,
        overdueCount: 1,
        billedStudents: 1,
      });
    });

    it('should list only trainer plans in GET /professional/subscription-plans', async () => {
      const res = await call(actingHeaders(), 'GET', '/professional/subscription-plans');

      expect(res.statusCode).toBe(OK);
      expect(idsOf(res.json())).toEqual([TRAINING_PLAN_ID]);
    });

    it('should answer 404 subscription.planNotFound for a nutrition plan in GET /professional/subscription-plans/:id', async () => {
      const res = await call(actingHeaders(), 'GET', `/professional/subscription-plans/${NUTRITION_PLAN_ID}`);

      expect(res.statusCode).toBe(NOT_FOUND);
      expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: SubscriptionMessageCode.PLAN_NOT_FOUND, message: expect.any(String) });
    });

    it('should list only trainer subscriptions in GET /professional/subscriptions', async () => {
      const res = await call(actingHeaders(), 'GET', '/professional/subscriptions');

      expect(res.statusCode).toBe(OK);
      expect(idsOf(res.json())).toEqual([TRAINING_SUBSCRIPTION_ID]);
    });

    it('should answer 404 for a nutrition subscription in GET /professional/subscriptions/:id', async () => {
      const res = await call(actingHeaders(), 'GET', `/professional/subscriptions/${NUTRITION_SUBSCRIPTION_ID}`);

      expect(res.statusCode).toBe(NOT_FOUND);
    });

    it('should keep GET /trainer/finance/overview on trainer payments only', async () => {
      const res = await call(actingHeaders(), 'GET', `/trainer/finance/overview?month=${MONTH}`);

      expect(res.statusCode).toBe(OK);
      expect(idsOf(res.json().payments)).toEqual([TRAINING_OVERDUE_PAYMENT_ID, TRAINING_PAID_PAYMENT_ID].sort());
    });
  });

  describe('collaborator with finance: edit acting', () => {
    beforeEach(async () => {
      await seedDualRoleOwner(EDIT);
    });

    it('should answer 404 subscription.paymentNotFound when marking a nutrition payment as paid, leaving it pending', async () => {
      const res = await call(actingHeaders(), 'POST', `/professional/payments/${NUTRITION_OVERDUE_PAYMENT_ID}/mark-paid`, {});

      expect(res.statusCode).toBe(NOT_FOUND);
      expect(res.json()).toMatchObject({ messageCode: SubscriptionMessageCode.PAYMENT_NOT_FOUND });
      expect(state.world.row('subscriptionPayment', { id: NUTRITION_OVERDUE_PAYMENT_ID }).status).toBe(PaymentStatus.PENDING);
    });

    it('should still mark a trainer payment as paid', async () => {
      const res = await call(actingHeaders(), 'POST', `/professional/payments/${TRAINING_OVERDUE_PAYMENT_ID}/mark-paid`, {});

      expect(res.statusCode).toBe(OK);
      expect(state.world.row('subscriptionPayment', { id: TRAINING_OVERDUE_PAYMENT_ID }).status).toBe(PaymentStatus.PAID);
    });

    it('should answer 422 subscription.serviceTypeNotAllowed when creating a nutrition plan, storing nothing', async () => {
      const payload = { name: 'Plano nutri', recurrence: SubscriptionRecurrence.MONTHLY, price: 120, serviceType: ServiceType.NUTRITION };

      const res = await call(actingHeaders(), 'POST', '/professional/subscription-plans', payload);

      expect(res.statusCode).toBe(UNPROCESSABLE_ENTITY);
      expect(res.json()).toMatchObject({ messageCode: SubscriptionMessageCode.SERVICE_TYPE_NOT_ALLOWED });
      expect(state.world.rows('subscriptionPlan', { nutritionistId: OWNER_NUTRITIONIST_ID }).map((plan) => plan.id)).toEqual([NUTRITION_PLAN_ID]);
    });
  });

  describe('the dual-role owner (not acting)', () => {
    beforeEach(async () => {
      await seedDualRoleOwner(VIEW);
    });

    it('should total the overdue debt of both rows in GET /professional/finance/summary', async () => {
      const res = await call(ownerHeaders(), 'GET', '/professional/finance/summary');

      expect(res.statusCode).toBe(OK);
      expect(res.json()).toEqual({ overdueCount: 2, overdueAmount: BOTH_SIDES_OVERDUE });
    });

    it('should list the payments of both rows in GET /professional/finance/overview', async () => {
      const res = await call(ownerHeaders(), 'GET', `/professional/finance/overview?month=${MONTH}`);

      expect(res.statusCode).toBe(OK);
      expect(idsOf(res.json().payments)).toEqual(
        [TRAINING_OVERDUE_PAYMENT_ID, TRAINING_PAID_PAYMENT_ID, NUTRITION_OVERDUE_PAYMENT_ID, NUTRITION_PAID_PAYMENT_ID].sort(),
      );
    });

    it('should list the plans of both rows in GET /professional/subscription-plans', async () => {
      const res = await call(ownerHeaders(), 'GET', '/professional/subscription-plans');

      expect(idsOf(res.json())).toEqual([TRAINING_PLAN_ID, NUTRITION_PLAN_ID].sort());
    });

    it('should list the subscriptions of both rows in GET /professional/subscriptions', async () => {
      const res = await call(ownerHeaders(), 'GET', '/professional/subscriptions');

      expect(idsOf(res.json())).toEqual([TRAINING_SUBSCRIPTION_ID, NUTRITION_SUBSCRIPTION_ID].sort());
    });
  });
});
