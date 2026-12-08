/**
 * When a participant starts counting in a weekly championship, and which weeks count for them (CAMP-11, CAMP-17).
 */

/**
 * Instant the participant started counting: the entry, or a later edit that moved the start.
 *
 * @param {{ createdAt: Date }} participant - ChallengeParticipant row
 * @param {{ startScheduledAt: Date|null }} challenge
 * @returns {Date}
 */
export function entryInstantOf(participant, challenge) {
  const entry = participant.createdAt;
  const moved = challenge.startScheduledAt;
  return moved && moved.getTime() > entry.getTime() ? moved : entry;
}

/**
 * Whether a week counts for the participant: it started at or after the entry instant.
 *
 * @param {Date} weekStartInstant - Monday 00:00 of the week in the trainer time zone
 * @param {Date} entryInstant - entryInstantOf output
 * @returns {boolean}
 */
export function weekCountsFrom(weekStartInstant, entryInstant) {
  return weekStartInstant.getTime() >= entryInstant.getTime();
}
