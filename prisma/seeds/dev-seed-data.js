// Static catalog for the local-dev seed. Determines what gets written
// every run. RNG-driven variation lives in dev-seed.js.

export const TRAINER = Object.freeze({
  email: 'trainer@treinoway.local',
  password: 'trainer123',
  firstName: 'José',
  lastName: 'Demo',
  gender: 'male',
  birthDate: '1985-03-15',
  professionalDocument: 'CREF-DEMO-001',
  gymName: 'Academia Demo',
  serviceMode: 'hybrid',
  notes: 'Conta de demonstração para desenvolvimento local.',
});

// Nutritionist-only account (no trainer role) — patients are the first `patientCount` students.
export const NUTRITIONIST = Object.freeze({
  email: 'nutri@treinoway.local',
  password: 'nutri123',
  firstName: 'Nina',
  lastName: 'Nutri',
  gender: 'female',
  birthDate: '1990-05-12',
  professionalDocument: 'CRN-DEMO-001',
  clinicName: 'Clínica Demo',
  serviceMode: 'online',
  patientCount: 3,
});

// DIAMOND trainer — use to test premium-only features (unlimited students, AI, branding, championships).
export const TRAINER_DIAMOND = Object.freeze({
  email: 'dev_diamond@treinoway.local',
  password: 'trainer123',
  firstName: 'Diana',
  lastName: 'Diamond',
  gender: 'female',
  birthDate: '1982-07-20',
  professionalDocument: 'CREF-DIAMOND-001',
  gymName: 'Diamond Studio',
  serviceMode: 'online',
  notes: 'Conta Diamond para testes de features premium.',
});

// PLATINUM trainer — seeded with 50 students to test downgrade soft-block path.
export const TRAINER_PLATINUM = Object.freeze({
  email: 'dev_platinum@treinoway.local',
  password: 'trainer123',
  firstName: 'Pedro',
  lastName: 'Platinum',
  gender: 'male',
  birthDate: '1979-11-05',
  professionalDocument: 'CREF-PLATINUM-001',
  gymName: 'Platinum Fitness',
  serviceMode: 'in_person',
  notes: 'Conta Platinum com 50 alunos para testes de soft-block e downgrade.',
});

// 10 students. Order matters — buckets in dev-seed.js index by position.
export const STUDENTS = Object.freeze([
  { firstName: 'Ana',      lastName: 'Souza',     gender: 'female', birthDate: '1992-04-22' },
  { firstName: 'Bruno',    lastName: 'Oliveira',  gender: 'male',   birthDate: '1988-09-10' },
  { firstName: 'Carla',    lastName: 'Santos',    gender: 'female', birthDate: '1995-12-03' },
  { firstName: 'Diego',    lastName: 'Pereira',   gender: 'male',   birthDate: '2000-07-18' },
  { firstName: 'Elisa',    lastName: 'Lima',      gender: 'female', birthDate: '1990-02-25' },
  { firstName: 'Felipe',   lastName: 'Costa',     gender: 'male',   birthDate: '1986-06-14' },
  { firstName: 'Gabriela', lastName: 'Almeida',   gender: 'female', birthDate: '1998-11-30' },
  { firstName: 'Hugo',     lastName: 'Ribeiro',   gender: 'male',   birthDate: '1993-08-05' },
  { firstName: 'Isabela',  lastName: 'Carvalho',  gender: 'female', birthDate: '2001-03-12' },
  { firstName: 'João',     lastName: 'Fernandes', gender: 'male',   birthDate: '1989-10-27' },
]);

// Adherence buckets — must sum to 10 students.
export const ADHERENCE_BUCKETS = Object.freeze([
  { label: 'high',    count: 2, sessionCount: 22, abandonedCount: 1, inProgressCount: 0 },
  { label: 'medium',  count: 3, sessionCount: 14, abandonedCount: 2, inProgressCount: 0 },
  { label: 'low',     count: 3, sessionCount: 7,  abandonedCount: 1, inProgressCount: 1 },
  { label: 'inactive',count: 2, sessionCount: 0,  abandonedCount: 0, inProgressCount: 0 },
]);

// 15 exercise templates owned by the demo trainer (isPublic: true).
// All strength entries use prescriptionMode='reps'; cardio uses 'duration'.
export const EXERCISE_TEMPLATES = Object.freeze([
  { name: 'Supino Reto',           type: 'strength', prescriptionMode: 'reps',     sets: 4, repetitions: { min: 8,  max: 12 }, hasLoad: true,  suggestedLoad: 60, restInterval: 120 },
  { name: 'Agachamento Livre',     type: 'strength', prescriptionMode: 'reps',     sets: 4, repetitions: { min: 6,  max: 10 }, hasLoad: true,  suggestedLoad: 80, restInterval: 180 },
  { name: 'Levantamento Terra',    type: 'strength', prescriptionMode: 'reps',     sets: 3, repetitions: { min: 5,  max: 8  }, hasLoad: true,  suggestedLoad: 100,restInterval: 180 },
  { name: 'Remada Curvada',        type: 'strength', prescriptionMode: 'reps',     sets: 4, repetitions: { min: 8,  max: 12 }, hasLoad: true,  suggestedLoad: 50, restInterval: 90  },
  { name: 'Desenvolvimento Militar',type:'strength', prescriptionMode: 'reps',     sets: 3, repetitions: { min: 8,  max: 10 }, hasLoad: true,  suggestedLoad: 35, restInterval: 90  },
  { name: 'Rosca Direta',          type: 'strength', prescriptionMode: 'reps',     sets: 3, repetitions: { min: 10, max: 12 }, hasLoad: true,  suggestedLoad: 20, restInterval: 60  },
  { name: 'Tríceps Pulley',        type: 'strength', prescriptionMode: 'reps',     sets: 3, repetitions: { min: 10, max: 15 }, hasLoad: true,  suggestedLoad: 25, restInterval: 60  },
  { name: 'Leg Press',             type: 'strength', prescriptionMode: 'reps',     sets: 4, repetitions: { min: 10, max: 15 }, hasLoad: true,  suggestedLoad: 150,restInterval: 120 },
  { name: 'Cadeira Extensora',     type: 'strength', prescriptionMode: 'reps',     sets: 3, repetitions: { min: 12, max: 15 }, hasLoad: true,  suggestedLoad: 40, restInterval: 60  },
  { name: 'Mesa Flexora',          type: 'strength', prescriptionMode: 'reps',     sets: 3, repetitions: { min: 12, max: 15 }, hasLoad: true,  suggestedLoad: 35, restInterval: 60  },
  { name: 'Stiff',                 type: 'strength', prescriptionMode: 'reps',     sets: 3, repetitions: { min: 10, max: 12 }, hasLoad: true,  suggestedLoad: 50, restInterval: 90  },
  { name: 'Pull Down',             type: 'strength', prescriptionMode: 'reps',     sets: 4, repetitions: { min: 8,  max: 12 }, hasLoad: true,  suggestedLoad: 55, restInterval: 90  },
  { name: 'Esteira',               type: 'cardio',   prescriptionMode: 'duration', sets: null, repetitions: null, duration: 1200, hasLoad: false, suggestedLoad: null, restInterval: null },
  { name: 'Bike',                  type: 'cardio',   prescriptionMode: 'duration', sets: null, repetitions: null, duration: 1500, hasLoad: false, suggestedLoad: null, restInterval: null },
  { name: 'Elíptico',              type: 'cardio',   prescriptionMode: 'duration', sets: null, repetitions: null, duration: 900,  hasLoad: false, suggestedLoad: null, restInterval: null },
]);

// Single public training template — references exercise templates by name.
export const TRAINING_TEMPLATE_FULL_BODY = Object.freeze({
  name: 'Full Body',
  description: 'Treino completo cobrindo padrões de movimento principais (push, pull, lower).',
  category: 'strength',
  bodySegment: 'full_body',
  isPublic: true,
  tags: ['demo', 'full-body'],
  exerciseNames: ['Agachamento Livre', 'Supino Reto', 'Remada Curvada', 'Desenvolvimento Militar', 'Stiff', 'Rosca Direta'],
});

// Per-student protocol structure (3 trainings/week + occasional cardio).
export const PROTOCOL_TRAININGS = Object.freeze([
  {
    name: 'Treino A — Push',
    category: 'strength',
    bodySegment: 'upper',
    weekDay: 'monday',
    order: 0,
    exerciseNames: ['Supino Reto', 'Desenvolvimento Militar', 'Tríceps Pulley', 'Rosca Direta'],
  },
  {
    name: 'Treino B — Pull',
    category: 'strength',
    bodySegment: 'upper',
    weekDay: 'wednesday',
    order: 1,
    exerciseNames: ['Remada Curvada', 'Pull Down', 'Levantamento Terra', 'Rosca Direta'],
  },
  {
    name: 'Treino C — Legs',
    category: 'strength',
    bodySegment: 'lower',
    weekDay: 'friday',
    order: 2,
    exerciseNames: ['Agachamento Livre', 'Leg Press', 'Cadeira Extensora', 'Mesa Flexora', 'Stiff'],
  },
]);

// Extra cardio training appended to one student's protocol for variation.
export const EXTRA_CARDIO_TRAINING = Object.freeze({
  name: 'Cardio Sábado',
  category: 'cardio',
  bodySegment: null,
  weekDay: 'saturday',
  order: 3,
  exerciseNames: ['Esteira', 'Bike'],
});

// Training level rotation (cycles through students).
export const TRAINING_LEVEL_CYCLE = Object.freeze(['beginner', 'intermediate', 'advanced']);

// ─── Subscription Plans & Assignments ────────────────────────────────────────
// 4 plans + 7 active assignments (3 students left without a plan so the
// empty state is exercisable). Mixed recurrences, discounts, and payment
// statuses (paid / pending / overdue) so Financeiro dashboard has real data.

export const SUBSCRIPTION_PLANS = Object.freeze([
  { key: 'mensal_standard', name: 'Mensal Standard', recurrence: 'monthly',    price: 150,  discountPercent: null, discountAmount: null },
  { key: 'mensal_premium',  name: 'Mensal Premium',  recurrence: 'monthly',    price: 250,  discountPercent: 10,   discountAmount: null },
  { key: 'trimestral',      name: 'Trimestral',      recurrence: 'quarterly',  price: 405,  discountPercent: null, discountAmount: 30  },
  { key: 'anual_vip',       name: 'Anual VIP',       recurrence: 'annual',     price: 1500, discountPercent: 15,   discountAmount: null },
]);

// Per-student assignment. studentIndex matches STUDENTS array position (0-based).
// startMonthsAgo: how long ago the subscription started.
// paidCycles: number of past cycles to mark as PAID (rest stay PENDING).
// If paidCycles < totalCycles - 1, the older pending cycles will appear as
// "Atrasado" on the dashboard (derived client-side from cycleEndDate < today).
export const SUBSCRIPTION_ASSIGNMENTS = Object.freeze([
  { studentIndex: 0, planKey: 'mensal_standard', startMonthsAgo: 6, paidCycles: 5, discountPercent: null, discountAmount: null },
  { studentIndex: 1, planKey: 'mensal_premium',  startMonthsAgo: 4, paidCycles: 2, discountPercent: null, discountAmount: null },
  { studentIndex: 2, planKey: 'trimestral',      startMonthsAgo: 6, paidCycles: 1, discountPercent: null, discountAmount: null },
  { studentIndex: 3, planKey: 'mensal_standard', startMonthsAgo: 3, paidCycles: 3, discountPercent: null, discountAmount: null },
  { studentIndex: 4, planKey: 'anual_vip',       startMonthsAgo: 2, paidCycles: 1, discountPercent: null, discountAmount: null },
  { studentIndex: 5, planKey: 'mensal_premium',  startMonthsAgo: 5, paidCycles: 3, discountPercent: 20,   discountAmount: null }, // override discount
  { studentIndex: 6, planKey: 'mensal_standard', startMonthsAgo: 1, paidCycles: 0, discountPercent: null, discountAmount: null },
]);

// ─── Championships (dev-seed-championship.js) ────────────────────────────────
// Students of TRAINER in every state the student app's championship screens show.
// A closed week is [workoutsDone, cardioDone] against the weekly target, 'paused' or
// 'neutral' (no target); the live week is the same, done counts this week so far.

export const CHAMPIONSHIP_SEED = Object.freeze({
  password: 'aluno123',
  emailPrefix: 'campeonato.',
  emailDomain: 'treinoway.local',
  target: Object.freeze({ workouts: 3, cardio: 1 }),
  protocolName: 'Protocolo Campeonato (dev)',
  linkedDaysAgo: 120,
});

// The four championships, keyed by role; names identify the seed's own rows on a rerun.
export const CHAMPIONSHIP_EVENTS = Object.freeze({
  active: { name: 'Campeonato Dev — Constância', description: 'Seis semanas de constância: treinos e cardio da semana.', weeks: 6, minPodiumWeeks: 2, visibility: 'full' },
  scheduled: { name: 'Campeonato Dev — Verão', description: 'Começa daqui a duas semanas.', weeks: 4, minPodiumWeeks: 2, visibility: 'full' },
  finished: { name: 'Campeonato Dev — Primavera', description: 'Encerrado, com pódio congelado.', weeks: 4, minPodiumWeeks: 2, visibility: 'full' },
  restricted: { name: 'Campeonato Dev — Só a posição', description: 'Visibilidade restrita: só a posição e a faixa.', weeks: 6, minPodiumWeeks: 2, visibility: 'position' },
});

// One account per state; `before` are closed weeks right before the active championship (streak only).
export const CHAMPIONSHIP_ACCOUNTS = Object.freeze([
  { key: 'sem', firstName: 'Sérgio', lastName: 'Sem Campeonato', gender: 'male', birthDate: '1991-02-10', appearAs: 'name', events: [] },
  { key: 'pendente', firstName: 'Paula', lastName: 'Pendente', gender: 'female', birthDate: '1994-05-21', appearAs: 'pending', events: ['active'],
    weeks: [[3, 1], [3, 1], [2, 1]], live: [2, 1] },
  { key: 'lider', firstName: 'Lucas', lastName: 'Líder', gender: 'male', birthDate: '1990-09-03', appearAs: 'name', avatar: 12, events: ['active'],
    before: [[3, 1], [3, 1], [3, 1], [3, 1]], weeks: [[3, 1], [3, 1], [3, 1]], live: [3, 1] },
  { key: 'anonimo', firstName: 'Ana', lastName: 'Anônima', gender: 'female', birthDate: '1996-12-14', appearAs: 'anonymous', events: ['active'],
    weeks: [[3, 1], [2, 1], [3, 0]], live: [2, 0] },
  { key: 'menor', firstName: 'Miguel', lastName: 'Menor', gender: 'male', birthDate: '2010-06-15', appearAs: 'name', events: ['active'],
    weeks: [[2, 1], [2, 1], [3, 1]], live: [2, 1] },
  { key: 'retomando', firstName: 'Rita', lastName: 'Retomando', gender: 'female', birthDate: '1988-03-30', appearAs: 'name', events: ['active'],
    weeks: ['paused', 'neutral', [1, 0]], live: [1, 1] },
  { key: 'varios', firstName: 'Vitor', lastName: 'Vários', gender: 'male', birthDate: '1993-07-07', appearAs: 'name', avatar: 33,
    events: ['active', 'scheduled', 'finished', 'restricted'],
    finished: [[3, 1], [3, 1], [3, 1], [3, 1]], weeks: [[3, 1], [3, 1], [3, 0]], live: [3, 1] },
]);

// Filler participants of the active championship, one band each (faixa as the board shows it).
export const CHAMPIONSHIP_PEER_PATTERNS = Object.freeze({
  full: { weeks: [[3, 1], [3, 1], [3, 1]], live: [2, 1] },
  constant: { weeks: [[3, 1], [3, 1], [2, 1]], live: [3, 1] },
  constantLate: { weeks: [[3, 1], [2, 1], [3, 1]], live: [1, 0] },
  steady: { weeks: [[2, 1], [2, 1], [2, 1]], live: [2, 1] },
  steadyCardioMiss: { weeks: [[3, 0], [3, 1], [2, 1]], live: [3, 0] },
  restarting: { weeks: [[1, 1], [2, 0], [1, 0]], live: [1, 0] },
  restartingCardio: { weeks: [[2, 0], [3, 0], [1, 1]], live: [0, 1] },
  entering: { weeks: ['neutral', 'paused', [3, 1]], live: 'neutral' },
  enteringLate: { weeks: ['neutral', 'neutral', [2, 1]], live: 'neutral' },
  pausedNow: { weeks: [[3, 1], [2, 1], [3, 1]], live: 'paused' },
});

// 28 peers: pattern, first name, last name; appearAs and avatar cycle by position.
export const CHAMPIONSHIP_PEERS = Object.freeze([
  ['full', 'Bianca', 'Moraes'], ['full', 'Caio', 'Teixeira'],
  ['constant', 'Daniela', 'Rocha'], ['constant', 'Eduardo', 'Martins'], ['constant', 'Fernanda', 'Barros'],
  ['constantLate', 'Gustavo', 'Pinto'], ['constantLate', 'Helena', 'Cardoso'], ['constantLate', 'Igor', 'Nunes'],
  ['steady', 'Juliana', 'Freitas'], ['steady', 'Kleber', 'Mendes'], ['steady', 'Larissa', 'Araújo'], ['steady', 'Marcelo', 'Dias'],
  ['steadyCardioMiss', 'Natália', 'Gomes'], ['steadyCardioMiss', 'Otávio', 'Correia'], ['steadyCardioMiss', 'Priscila', 'Vieira'],
  ['restarting', 'Rafael', 'Monteiro'], ['restarting', 'Sabrina', 'Lopes'], ['restarting', 'Thiago', 'Ramos'],
  ['restartingCardio', 'Úrsula', 'Castro'], ['restartingCardio', 'Vinícius', 'Duarte'], ['restartingCardio', 'Wanda', 'Farias'],
  ['entering', 'Yago', 'Melo'], ['entering', 'Zélia', 'Batista'],
  ['enteringLate', 'André', 'Cunha'], ['enteringLate', 'Beatriz', 'Pires'],
  ['pausedNow', 'César', 'Moura'], ['pausedNow', 'Débora', 'Campos'], ['pausedNow', 'Elias', 'Reis'],
]);

// Peers (by index in CHAMPIONSHIP_PEERS) that also join the other championships.
export const CHAMPIONSHIP_PEER_EVENTS = Object.freeze({
  scheduled: [2, 8, 15],
  finished: [2, 3, 5, 8, 9, 12, 15, 21],
  restricted: [3, 6, 10, 13, 16, 19],
});
