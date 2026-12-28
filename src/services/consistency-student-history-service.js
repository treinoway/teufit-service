import { studentWeeks } from '../helpers/consistency-streak.js';

const HISTORY_SELECT = Object.freeze({
  studentId: true,
  trainerId: true,
  weekStart: true,
  status: true,
  score: true,
  streakThreshold: true,
  jokerUsed: true,
});

// Weekly results filter: the given students with any trainer, up to a week start when given
function historyWhere(studentIds, upTo) {
  const where = { studentId: { in: studentIds } };
  if (upTo) where.weekStart = { lte: upTo };
  return where;
}

// Weeks of each student with every trainer (most recent first), read in one query (AD-021, GAM-48)
export async function historyOf(prisma, studentIds, { upTo } = {}) {
  const history = new Map();
  if (studentIds.length === 0) return history;
  const rows = await prisma.consistencyWeeklyResult.findMany({
    where: historyWhere(studentIds, upTo),
    select: HISTORY_SELECT,
    orderBy: { weekStart: 'desc' },
  });
  const rowsByStudent = new Map(studentIds.map((studentId) => [studentId, []]));
  for (const row of rows) rowsByStudent.get(row.studentId)?.push(row);
  for (const [studentId, studentRows] of rowsByStudent) history.set(studentId, studentWeeks(studentRows));
  return history;
}
