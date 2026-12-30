import { prisma } from '../db.js';
import { Roles } from '../constants/roles.js';
import { buildUserSelect } from '../helpers/user-query-builder.js';
import { ensureProfileForUser } from './auth-service.js';
import s3BucketHandler from '../config/s3-bucket-handler.js';
import { formatDateOnly, parseDateOnlyAsUtc } from '../helpers/date-helpers.js';
import { getAddressByPostalCode } from './address-service.js';
import { maybeMarkProfileComplete } from './trainer-onboarding-service.js';
import { seedExampleRoutine } from './trainer-example-routine-service.js';
import emailHandler from '../config/email-handler.js';
import { buildPlatformPlanForMe } from './platform-plan-service.js';
import { hasBetaAccess } from '../helpers/beta-access.js';
import { signupFounderEligibleUntil } from '../helpers/platform-billing.js';
import { parseBool } from '../helpers/env.js';
import { isUserEmailVerified } from './email-verification-service.js';
import { PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../constants/platform-plan.js';
import { isDigitlessResend, isSameOrTruncatedPhone, normalizePhone } from '../helpers/phone.js';

async function computeHasActiveTrainer(userId) {
	const link = await prisma.trainerStudent.findFirst({
		where: { studentId: userId },
		select: { id: true },
	});
	return Boolean(link);
}

async function toUserProfile(user, { hasActiveTrainer, platformPlan, betaAccess, emailVerified } = {}) {
	if (!user) return null;

	const avatarUrl = await s3BucketHandler.resolveUrl(user.avatarUrl);

	const profile = {
		id: user.id,
		email: user.email,
		roles: user.roles,
		status: user.status,
		firstName: user.firstName,
		lastName: user.lastName,
		gender: user.gender,
		birthDate: formatDateOnly(user.birthDate),
		avatarUrl,
		phone: user.phone,
		hasActiveTrainer: hasActiveTrainer === true,
		betaAccess: betaAccess === true,
		emailVerified: emailVerified === true,
	};

	// Only include relations that were loaded (not undefined)
	// This allows for selective loading via query parameters
	if (user.address !== undefined) {
		profile.address = user.address ? {
			id: user.address.id,
			line1: user.address.line1,
			line2: user.address.line2,
			neighborhood: user.address.neighborhood,
			city: user.address.city,
			state: user.address.state,
			stateCode: user.address.stateCode,
			country: user.address.country,
			countryCode: user.address.countryCode,
			postalCode: user.address.postalCode,
		} : null;
	}

	if (user.socials !== undefined) {
		profile.socials = user.socials ? {
			id: user.socials.id,
			instagram: user.socials.instagram,
			whatsapp: user.socials.whatsapp,
			x: user.socials.x,
			threads: user.socials.threads,
			youtube: user.socials.youtube,
			linkedin: user.socials.linkedin,
			facebook: user.socials.facebook,
		} : null;
	}

	if (user.preferences !== undefined) {
		profile.preferences = user.preferences ? {
			activeProfile: user.preferences.activeProfile,
			rawPreferences: user.preferences.rawPreferences,
		} : null;
	}

	// trainer is only present when trainerOnboarding was requested via ?include
	if (user.trainer !== undefined) {
		profile.trainerOnboarding = user.trainer ? {
			profileCompletedAt: user.trainer.profileCompletedAt?.toISOString() ?? null,
			firstStudentLinkedAt: user.trainer.firstStudentLinkedAt?.toISOString() ?? null,
			firstProtocolCreatedAt: user.trainer.firstProtocolCreatedAt?.toISOString() ?? null,
			firstStudentInvitedAt: user.trainer.firstStudentInvitedAt?.toISOString() ?? null,
			firstAnamnesisSentAt: user.trainer.firstAnamnesisSentAt?.toISOString() ?? null,
			brandingConfiguredAt: user.trainer.brandingConfiguredAt?.toISOString() ?? null,
			profileCompleted: user.trainer.profileCompletedAt !== null,
			firstStudentLinked: user.trainer.firstStudentLinkedAt !== null,
			firstProtocolCreated: user.trainer.firstProtocolCreatedAt !== null,
			firstStudentInvited: Boolean(user.trainer.firstStudentInvitedAt),
			firstAnamnesisSent: Boolean(user.trainer.firstAnamnesisSentAt),
			brandingConfigured: Boolean(user.trainer.brandingConfiguredAt),
		} : null;
	}

	// platformPlan is present only when the user has a trainer profile
	if (platformPlan !== undefined) {
		profile.platformPlan = platformPlan;
	}

	return profile;
}

/**
 * Get user profile with selective relation loading.
 *
 * @param {string} userId - User ID
 * @param {string[]} includeRelations - Relations to include (default: [])
 * @returns {Promise<Object>} User profile with requested relations
 *
 * @example
 * // Minimal payload (no relations)
 * getUserProfileById('user123', [])
 *
 * @example
 * // Include specific relations
 * getUserProfileById('user123', ['address', 'socials'])
 */
export async function getUserProfileById(userId, includeRelations = []) {
	if (!userId) {
		const err = new Error('userId is required');
		err.code = 'USER_ID_REQUIRED';
		err.statusCode = 400;
		throw err;
	}

	const select = buildUserSelect(includeRelations);

	// Always fetch trainer.id so we can build platformPlan without a second
	// roundtrip. When trainerOnboarding was also requested, buildUserSelect
	// already set select.trainer to the milestone fields; we merge id: true
	// into that existing select. Otherwise we add the relation from scratch.
	if (select.trainer) {
		select.trainer.select.id = true;
	} else {
		select.trainer = { select: { id: true } };
	}

	const [user, hasActiveTrainer, emailVerified] = await Promise.all([
		prisma.user.findUnique({ where: { id: userId }, select }),
		computeHasActiveTrainer(userId),
		isUserEmailVerified(prisma, userId),
	]);

	if (!user) {
		const err = new Error('User not found');
		err.code = 'USER_NOT_FOUND';
		err.statusCode = 404;
		throw err;
	}

	// Attach platformPlan only for users with a trainer profile.
	// Non-trainer users (student-only) get no platformPlan field.
	let platformPlan;
	if (Array.isArray(user.roles) && user.roles.includes(Roles.TRAINER)) {
		const trainerId = user.trainer?.id;
		if (trainerId) {
			platformPlan = await buildPlatformPlanForMe(prisma, trainerId);
		}
	}

	// When trainerOnboarding was NOT requested, trainer was fetched only for
	// its id (used above for platformPlan). Strip it so toUserProfile does not
	// accidentally render a partial trainerOnboarding shape in the response.
	if (!includeRelations.includes('trainerOnboarding')) {
		user.trainer = undefined;
	}

	const betaAccess = await hasBetaAccess(user);

	return toUserProfile(user, { hasActiveTrainer, platformPlan, betaAccess, emailVerified });
}

// Seeds the example routine for a new trainer on the global client; a failure must never block the role grant.
async function seedExampleRoutineSafely({ trainerId }) {
	try {
		await seedExampleRoutine({ trainerId, tx: prisma });
	} catch (error) {
		console.error(`Failed to seed example routine (non-critical): ${error.message}`);
	}
}

// Hands the task to the caller's post-commit scheduler, or runs it now (awaited) when there is none.
async function runAfterCommit(onCommit, task) {
	if (onCommit) {
		onCommit(task);
		return;
	}
	await task();
}

// Fire-and-forget welcome email: sync throws and rejections are logged, never propagated.
function sendTrainerWelcomeEmailSafely({ to, firstName }) {
	try {
		Promise.resolve(emailHandler.sendTrainerWelcomeEmail({ to, firstName })).catch((error) => {
			console.error(`Failed to send trainer welcome email (non-critical): ${error.message}`);
		});
	} catch (error) {
		console.error(`Failed to send trainer welcome email (non-critical): ${error.message}`);
	}
}

// Subscription a brand-new trainer starts with, in every billing mode: FREE, with no trial and the founder offer while its signup deadline is ahead (a trainer invite grants BETA afterwards).
function buildFirstSubscriptionData(trainerId) {
	return {
		trainerId,
		tier: PLATFORM_PLAN_TIERS.FREE,
		status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
		founderEligibleUntil: signupFounderEligibleUntil(new Date()),
	};
}

// Ensures the Trainer row on the given client; a row created now also gets its first (FREE) subscription.
async function ensureTrainerProfileOn(db, userId) {
	const profile = await ensureProfileForUser({ userId, role: Roles.TRAINER, tx: db });
	if (profile?.created) {
		await db.platformSubscription.create({ data: buildFirstSubscriptionData(profile.trainerId) });
	}
	return profile;
}

// Ensures the Trainer row and, only when it is created, its FREE subscription, atomically (own transaction unless the caller passed one).
async function ensureTrainerProfileWithPlan(userId, tx) {
	if (tx) return ensureTrainerProfileOn(tx, userId);
	return prisma.$transaction((transaction) => ensureTrainerProfileOn(transaction, userId));
}

/**
 * Grants the trainer role + Trainer row and makes trainer the active profile.
 * A Trainer row created here gets an ACTIVE FREE PlatformSubscription (no
 * trial; a trainer invite grants BETA on top of it); an existing Trainer (and
 * whatever subscription it has) is never touched.
 * Idempotent. Pass `tx` to run inside a caller's interactive transaction (e.g.
 * signup via trainer invite, where the user row is not committed yet).
 * Pass `onCommit(task)` to defer the example-routine seeding and the welcome
 * email until the caller's transaction commits; without it they run immediately.
 */
export async function setActiveProfileToTrainer(userId, { tx, onCommit } = {}) {
	const db = tx ?? prisma;
	if (!userId) {
		const err = new Error('userId is required');
		err.code = 'USER_ID_REQUIRED';
		err.statusCode = 400;
		throw err;
	}

	// Ensure the user has the TRAINER role in addition to any existing roles.
	const user = await db.user.findUnique({
		where: { id: userId },
		select: { roles: true, email: true, firstName: true },
	});

	if (!user) {
		const err = new Error('User not found');
		err.code = 'USER_NOT_FOUND';
		err.statusCode = 404;
		throw err;
	}

	const currentRoles = Array.isArray(user.roles) ? user.roles : [];
	if (!currentRoles.includes(Roles.TRAINER)) {
		await db.user.update({
			where: { id: userId },
			data: {
				roles: {
					set: [...currentRoles, Roles.TRAINER],
				},
			},
		});
	}

	const profile = await ensureTrainerProfileWithPlan(userId, tx);
	if (profile?.created) {
		const seedRoutine = () => seedExampleRoutineSafely({ trainerId: profile.trainerId });
		const sendWelcomeEmail = () => sendTrainerWelcomeEmailSafely({ to: user.email, firstName: user.firstName });
		await runAfterCommit(onCommit, seedRoutine);
		await runAfterCommit(onCommit, sendWelcomeEmail);
	}

	// If the user already had all required profile fields filled before becoming a trainer,
	// mark the profile milestone immediately — it would otherwise stay null until the
	// next profile PATCH, which is incorrect.
	await maybeMarkProfileComplete({ userId, tx });

	const preferences = await db.userPreferences.upsert({
		where: { userId },
		create: { userId, activeProfile: 'trainer' },
		update: { activeProfile: 'trainer' },
	});

	return preferences;
}

export async function setActiveProfileToNutritionist(userId) {
	if (!userId) {
		const err = new Error('userId is required');
		err.code = 'USER_ID_REQUIRED';
		err.statusCode = 400;
		throw err;
	}

	const user = await prisma.user.findUnique({
		where: { id: userId },
		select: { roles: true },
	});

	if (!user) {
		const err = new Error('User not found');
		err.code = 'USER_NOT_FOUND';
		err.statusCode = 404;
		throw err;
	}

	const currentRoles = Array.isArray(user.roles) ? user.roles : [];
	if (!currentRoles.includes(Roles.NUTRITIONIST)) {
		await prisma.user.update({
			where: { id: userId },
			data: {
				roles: {
					set: [...currentRoles, Roles.NUTRITIONIST],
				},
			},
		});
	}

	await ensureProfileForUser({ userId, role: Roles.NUTRITIONIST });

	const preferences = await prisma.userPreferences.upsert({
		where: { userId },
		create: { userId, activeProfile: 'nutritionist' },
		update: { activeProfile: 'nutritionist' },
	});

	return preferences;
}

/**
 * Phone to write for a PATCH /me/profile body: the `phone` key wins (null clears), else the normalized socials.whatsapp of old apps when it really changed (not a re-sent or digitless re-masked stored value), else undefined (untouched).
 *
 * @param {{ phone?: string|null, socials?: { whatsapp?: string|null } }} body
 * @param {string|null|undefined} storedWhatsapp - Raw whatsapp currently saved on the user's socials
 * @returns {string|null|undefined}
 */
function resolvePhoneUpdate({ phone, socials }, storedWhatsapp) {
	if (phone !== undefined) return phone;
	if (socials?.whatsapp === undefined) return undefined;
	// why: old apps re-mask the stored whatsapp and re-send it on every save; mirroring that would overwrite the phone
	if (isSameOrTruncatedPhone(storedWhatsapp, socials.whatsapp)) return undefined;
	if (isDigitlessResend(storedWhatsapp, socials.whatsapp)) return undefined;
	return normalizePhone(socials.whatsapp);
}

/**
 * Update user profile including personal data, address, and socials.
 * All fields are optional - only provided fields will be updated.
 */
export async function updateUserProfile(userId, data) {
	try {
if (!userId) {
		const err = new Error('userId is required');
		err.code = 'USER_ID_REQUIRED';
		err.statusCode = 400;
		throw err;
	}

	// Verify user exists
	const user = await prisma.user.findUnique({
		where: { id: userId },
		select: { id: true, socials: { select: { whatsapp: true } } },
	});

	if (!user) {
		const err = new Error('User not found');
		err.code = 'USER_NOT_FOUND';
		err.statusCode = 404;
		throw err;
	}

	const { address, socials, preferences, firstName, lastName, birthDate, avatarUrl, gender } = data;
	const phoneUpdate = resolvePhoneUpdate(data, user.socials?.whatsapp);

	// Validate CEP existence before proceeding (skipped in test environments)
	if (address?.postalCode && !parseBool(process.env.DISABLE_POSTAL_CODE_VALIDATION, false)) {
		await getAddressByPostalCode(address.postalCode);
	}

	// Build user update data
	const userUpdateData = {};
	if (firstName !== undefined) userUpdateData.firstName = firstName;
	if (lastName !== undefined) userUpdateData.lastName = lastName;
	if (gender !== undefined) userUpdateData.gender = gender;
	if (avatarUrl !== undefined) userUpdateData.avatarUrl = avatarUrl;
	if (phoneUpdate !== undefined) userUpdateData.phone = phoneUpdate;
	if (birthDate !== undefined) {
		userUpdateData.birthDate = parseDateOnlyAsUtc(birthDate);
	}

	// Prepare nested updates for address and socials
	const addressUpdate = address ? {
		upsert: {
			create: {
				line1: address.line1 || null,
				line2: address.line2 || null,
				neighborhood: address.neighborhood || null,
				city: address.city || null,
				state: address.state || null,
				stateCode: address.stateCode || null,
				country: address.country || null,
				countryCode: address.countryCode || null,
				postalCode: address.postalCode || null,
			},
			update: {
				...(address.line1 !== undefined && { line1: address.line1 }),
				...(address.line2 !== undefined && { line2: address.line2 }),
				...(address.neighborhood !== undefined && { neighborhood: address.neighborhood }),
				...(address.city !== undefined && { city: address.city }),
				...(address.state !== undefined && { state: address.state }),
				...(address.stateCode !== undefined && { stateCode: address.stateCode }),
				...(address.country !== undefined && { country: address.country }),
				...(address.countryCode !== undefined && { countryCode: address.countryCode }),
				...(address.postalCode !== undefined && { postalCode: address.postalCode }),
			},
		},
	} : undefined;

	const socialsUpdate = socials ? {
		upsert: {
			create: {
				instagram: socials.instagram || null,
				whatsapp: socials.whatsapp || null,
				x: socials.x || null,
				threads: socials.threads || null,
				youtube: socials.youtube || null,
				linkedin: socials.linkedin || null,
				facebook: socials.facebook || null,
			},
			update: {
				...(socials.instagram !== undefined && { instagram: socials.instagram }),
				...(socials.whatsapp !== undefined && { whatsapp: socials.whatsapp }),
				...(socials.x !== undefined && { x: socials.x }),
				...(socials.threads !== undefined && { threads: socials.threads }),
				...(socials.youtube !== undefined && { youtube: socials.youtube }),
				...(socials.linkedin !== undefined && { linkedin: socials.linkedin }),
				...(socials.facebook !== undefined && { facebook: socials.facebook }),
			},
		},
	} : undefined;

	const preferencesUpdate = preferences ? {
		upsert: {
			create: {
				...(preferences.rawPreferences !== undefined && { rawPreferences: preferences.rawPreferences }),
			},
			update: {
				...(preferences.rawPreferences !== undefined && { rawPreferences: preferences.rawPreferences }),
			},
		},
	} : undefined;

	// Perform update with nested upserts
	const updatedUser = await prisma.user.update({
		where: { id: userId },
		data: {
			...userUpdateData,
			...(addressUpdate && { address: addressUpdate }),
			...(socialsUpdate && { socials: socialsUpdate }),
			...(preferencesUpdate && { preferences: preferencesUpdate }),
		},
		select: {
			id: true,
			email: true,
			roles: true,
			status: true,
			firstName: true,
			lastName: true,
			gender: true,
			birthDate: true,
			avatarUrl: true,
			phone: true,
			address: {
				select: {
					id: true,
					line1: true,
					line2: true,
					neighborhood: true,
					city: true,
					state: true,
					stateCode: true,
					country: true,
					countryCode: true,
					postalCode: true,
				},
			},
			socials: {
				select: {
					id: true,
					instagram: true,
					whatsapp: true,
					x: true,
					threads: true,
					youtube: true,
					linkedin: true,
					facebook: true,
				},
			},
			preferences: {
				select: {
					activeProfile: true,
					rawPreferences: true,
				},
			},
		},
	});

	if (Array.isArray(updatedUser.roles) && updatedUser.roles.includes(Roles.TRAINER)) {
		await maybeMarkProfileComplete({ userId });
	}

	const [hasActiveTrainer, betaAccess, emailVerified] = await Promise.all([
		computeHasActiveTrainer(userId),
		hasBetaAccess(updatedUser),
		isUserEmailVerified(prisma, userId),
	]);

	return toUserProfile(updatedUser, { hasActiveTrainer, betaAccess, emailVerified });
	}catch (err) {
		console.error('Error in updateUserProfile:', err);
		throw err;
	}

}
