import config from '../../config/index.js';
import {
  ASAAS_CYCLES,
  FOUNDER_DISCOUNT_TIERS,
  FOUNDER_MONTHLY_CENTS,
  PLAN_PRICES,
  PLATFORM_BILLING_MODES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  isPaidTier,
} from '../constants/platform-plan.js';
import { Roles } from '../constants/roles.js';
import { addMonthsClamped } from './date-helpers.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const CENTS_PER_UNIT = 100;
const PERCENT = 100;
const MONTHS_PER_YEAR = 12;
const CPF_LENGTH = 11;
const CNPJ_LENGTH = 14;
const TAX_ID_MODULUS = 11;
const CNPJ_FIRST_WEIGHTS = Object.freeze([5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
const CNPJ_SECOND_WEIGHTS = Object.freeze([6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
const REPEATED_DIGIT = /^(\d)\1+$/;

// Parses a stored instant, answering null for an empty or unparseable value.
function toDateOrNull(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Reads the platform billing settings at call time (never captured at import), with the beta end and the founder signup deadline as a Date or null.
export function getBillingSettings() {
  const settings = config.platformBilling ?? {};
  return {
    enabled: settings.enabled === true,
    betaEndsAt: toDateOrNull(settings.betaEndDate),
    founderSignupEndsAt: toDateOrNull(settings.founderSignupEndDate),
    trialDays: settings.trialDays,
    founderDiscountPercent: settings.founderDiscountPercent,
    founderGraceDays: settings.founderGraceDays,
  };
}

// Whether platform billing is switched on right now for every trainer (the admins mode does not count).
export function isBillingEnabled() {
  return getBillingSettings().enabled;
}

// Billing mode configured right now: true (every trainer), the admins mode (admin trainers only) or false.
function getBillingMode() {
  const enabled = config.platformBilling?.enabled;
  return enabled === true || enabled === PLATFORM_BILLING_MODES.ADMINS ? enabled : false;
}

// Whether billing is in the admins mode, where it applies only to the trainers whose user holds the admin role.
function isAdminsMode() {
  return getBillingMode() === PLATFORM_BILLING_MODES.ADMINS;
}

// Whether platform billing applies to any trainer right now: on for everyone or for the admin trainers only.
export function isBillingSwitchedOn() {
  return getBillingMode() !== false;
}

// Whether platform billing is on for a user holding the given roles; the roles must come from the database, never from a token.
export function isBillingEnabledForRoles(roles) {
  if (!isAdminsMode()) return getBillingMode() === true;
  return Array.isArray(roles) && roles.includes(Roles.ADMIN);
}

/**
 * Whether platform billing is on for the trainer the lookup names; the lookup (and the read of the roles) only runs in the admins mode.
 * @param {object} prisma
 * @param {() => Promise<string | null> | string | null} findTrainerId - answers the Trainer.id, or null when there is none
 * @returns {Promise<boolean>} false in the admins mode when no trainer is found
 */
export async function isBillingEnabledForTrainerOf(prisma, findTrainerId) {
  if (!isAdminsMode()) return getBillingMode() === true;
  const trainerId = await findTrainerId();
  if (!trainerId) return false;
  const trainer = await prisma.trainer.findUnique({ where: { id: trainerId }, select: { user: { select: { roles: true } } } });
  return isBillingEnabledForRoles(trainer?.user?.roles);
}

// Whether platform billing is on for the trainer, judged by the roles stored for its user.
export function isBillingEnabledForTrainer(prisma, trainerId) {
  return isBillingEnabledForTrainerOf(prisma, () => trainerId);
}

// Whether platform billing is on for the user, judged by the roles stored for it (a token may carry stale roles).
export async function isBillingEnabledForUser(prisma, userId) {
  if (!isAdminsMode()) return getBillingMode() === true;
  if (!userId) return false;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { roles: true } });
  return isBillingEnabledForRoles(user?.roles);
}

// Where clause that keeps the subscriptions billing applies to: every one, or in the admins mode those of admin trainers.
export function billedSubscriptionsWhere() {
  return isAdminsMode() ? { trainer: { user: { roles: { has: Roles.ADMIN } } } } : {};
}

// Returns the instant `days` after the given date (fractions allowed).
export function addDays(date, days) {
  return new Date(date.getTime() + days * MS_PER_DAY);
}

// Rounds a BRL amount to cents.
export function roundMoney(amount) {
  return Math.round(amount * CENTS_PER_UNIT) / CENTS_PER_UNIT;
}

// Whether the cycle is the yearly one; anything else (including a legacy null) bills monthly.
function isYearly(billingCycle) {
  return billingCycle === ASAAS_CYCLES.YEARLY;
}

// List price of a paid tier for the cycle.
export function getListPrice(tier, billingCycle) {
  const prices = PLAN_PRICES[tier];
  return isYearly(billingCycle) ? prices.yearly : prices.monthly;
}

// Founder price of a tier: the list price less the discount, floored, with the monthly one ending in ,90.
function getFounderPrice(tier, billingCycle, discountPercent) {
  const discounted = Math.floor((getListPrice(tier, billingCycle) * (PERCENT - discountPercent)) / PERCENT);
  return isYearly(billingCycle) ? discounted : roundMoney(discounted + FOUNDER_MONTHLY_CENTS);
}

// Prices a tier for the cycle: `amount` is what the trainer pays, `listAmount` the public price.
export function getPlanPrice(tier, billingCycle, founderEligible, settings = getBillingSettings()) {
  const listAmount = getListPrice(tier, billingCycle);
  const founderApplied = Boolean(founderEligible) && FOUNDER_DISCOUNT_TIERS.includes(tier);
  const amount = founderApplied ? getFounderPrice(tier, billingCycle, settings.founderDiscountPercent) : listAmount;
  return { listAmount, amount, founderApplied };
}

// Until when the founder offer of a BETA trainer lasts: the beta end plus the grace days, or null without a beta end.
function betaFounderExpiry(settings) {
  return settings.betaEndsAt ? addDays(settings.betaEndsAt, settings.founderGraceDays) : null;
}

// Until when a trainer who signs up now may buy a first subscription at the founder price: the signup deadline while it is ahead, else null.
export function signupFounderEligibleUntil(now, settings = getBillingSettings()) {
  const deadline = settings.founderSignupEndsAt;
  return deadline && now.getTime() < deadline.getTime() ? deadline : null;
}

// Whether the row is linked to a paid subscription with any provider (Stripe today, Asaas for rows billed before the move).
export function hasBillingSubscription(subscription) {
  return Boolean(subscription?.stripeSubscriptionId || subscription?.asaasSubscriptionId);
}

// Whether a BETA row holds a Stripe trial: the bought plan's first charge waits for the end of the beta, nothing is paid yet.
function isUnpaidStripeTrial(subscription) {
  return subscription.tier === PLATFORM_PLAN_TIERS.BETA && Boolean(subscription.stripeSubscriptionId);
}

// Whether the row holds a founder-priced subscription that was already paid (an open checkout or a Stripe trial does not count).
function hasFounderSubscription(subscription) {
  if (!subscription?.founderPricing || subscription.checkoutPendingSince || isUnpaidStripeTrial(subscription)) return false;
  return hasBillingSubscription(subscription);
}

// Whether the trainer started a paid subscription on this row: a legacy trial, an admin grant or an unpaid checkout has not.
export function hasStartedSubscription(subscription) {
  if (!isPaidTier(subscription?.tier) || subscription.status === PLATFORM_SUBSCRIPTION_STATUSES.TRIALING) return false;
  return hasBillingSubscription(subscription) || Boolean(subscription.billingCycle && !subscription.checkoutPendingSince);
}

// Describes the founder offer of a trainer: subscribed at the founder price, still eligible for a first subscription (BETA or inside the window) or not.
export function resolveFounderState(subscription, now, settings = getBillingSettings()) {
  const discountPercent = settings.founderDiscountPercent;
  if (hasFounderSubscription(subscription)) return { eligible: true, active: true, discountPercent, expiresAt: null };
  if (subscription?.tier === PLATFORM_PLAN_TIERS.BETA) {
    return { eligible: true, active: false, discountPercent, expiresAt: betaFounderExpiry(settings) };
  }
  const until = hasStartedSubscription(subscription) ? null : (subscription?.founderEligibleUntil ?? null);
  const eligible = until !== null && until.getTime() > now.getTime();
  return { eligible, active: false, discountPercent, expiresAt: eligible ? until : null };
}

// Until when a trainer may still buy a first subscription at the founder price once the given row is moved to FREE; a started subscription ends the offer.
export function nextFounderEligibleUntil(subscription) {
  if (hasStartedSubscription(subscription)) return null;
  const stored = subscription.founderEligibleUntil ?? null;
  const betaExpiry = subscription.tier === PLATFORM_PLAN_TIERS.BETA ? betaFounderExpiry(getBillingSettings()) : null;
  if (!stored || !betaExpiry) return stored ?? betaExpiry;
  return stored.getTime() > betaExpiry.getTime() ? stored : betaExpiry;
}

// Moves an instant by calendar months in UTC, keeping the time of day and clamping to the last day of the month (Jan 31 + 1 = Feb 28).
function shiftMonths(date, months) {
  const startOfDay = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return new Date(addMonthsClamped(date, months).getTime() + (date.getTime() - startOfDay));
}

// Number of months one billing cycle lasts: twelve for YEARLY, one otherwise.
function monthsPerCycle(billingCycle) {
  return isYearly(billingCycle) ? MONTHS_PER_YEAR : 1;
}

// Returns the end of the billing period that starts at the given date: one year later for YEARLY, one month otherwise.
export function addBillingCycle(date, billingCycle) {
  return shiftMonths(date, monthsPerCycle(billingCycle));
}

// Start of the billing period of a subscription, derived from its end and cycle when it was never stored.
export function resolvePeriodStart(subscription) {
  if (subscription.currentPeriodStart) return subscription.currentPeriodStart;
  if (!subscription.currentPeriodEnd) return null;
  return shiftMonths(subscription.currentPeriodEnd, -monthsPerCycle(subscription.billingCycle));
}

// Check digit of a CPF or CNPJ from its leading digits and their weights.
function taxIdCheckDigit(digits, weights) {
  const sum = weights.reduce((total, weight, index) => total + Number(digits[index]) * weight, 0);
  const remainder = sum % TAX_ID_MODULUS;
  return remainder < 2 ? 0 : TAX_ID_MODULUS - remainder;
}

// Weights of a CPF check digit: from `first` down to 2.
function cpfWeights(first) {
  return Array.from({ length: first - 1 }, (_, index) => first - index);
}

// Whether the 11 digits are a CPF with valid check digits.
function isValidCpf(digits) {
  const first = taxIdCheckDigit(digits, cpfWeights(CPF_LENGTH - 1));
  const second = taxIdCheckDigit(digits, cpfWeights(CPF_LENGTH));
  return first === Number(digits[CPF_LENGTH - 2]) && second === Number(digits[CPF_LENGTH - 1]);
}

// Whether the 14 digits are a CNPJ with valid check digits.
function isValidCnpj(digits) {
  const first = taxIdCheckDigit(digits, CNPJ_FIRST_WEIGHTS);
  const second = taxIdCheckDigit(digits, CNPJ_SECOND_WEIGHTS);
  return first === Number(digits[CNPJ_LENGTH - 2]) && second === Number(digits[CNPJ_LENGTH - 1]);
}

// Reduces a CPF or CNPJ to its digits, answering null when it is missing or not a valid one.
export function normalizeTaxId(rawTaxId) {
  const digits = String(rawTaxId ?? '').replace(/\D/g, '');
  if (REPEATED_DIGIT.test(digits)) return null;
  if (digits.length === CPF_LENGTH) return isValidCpf(digits) ? digits : null;
  if (digits.length === CNPJ_LENGTH) return isValidCnpj(digits) ? digits : null;
  return null;
}
