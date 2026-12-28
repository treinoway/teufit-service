-- AlterTable
ALTER TABLE "challenges" ADD COLUMN     "summary_seen_at" TIMESTAMPTZ(6);

-- AlterTable
ALTER TABLE "consistency_ranking_configs" ADD COLUMN     "badges_enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "joker_enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "reminders_enabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "streak_threshold" INTEGER NOT NULL DEFAULT 100;

-- AlterTable
ALTER TABLE "consistency_weekly_results" ADD COLUMN     "joker_used" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "streak_threshold" INTEGER NOT NULL DEFAULT 100;

-- CreateTable
CREATE TABLE "consistency_badges" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "challenge_id" UUID,
    "type" TEXT NOT NULL,
    "level" INTEGER,
    "week_start" DATE,
    "detail" JSONB,
    "unique_key" TEXT NOT NULL,
    "earned_at" TIMESTAMPTZ(6) NOT NULL,
    "congratulated_at" TIMESTAMPTZ(6),

    CONSTRAINT "consistency_badges_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "push_tokens" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "push_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_logs" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "dedup_key" TEXT NOT NULL,
    "system" BOOLEAN NOT NULL,
    "week_start" DATE NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMPTZ(6),

    CONSTRAINT "notification_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consistency_moment_acks" (
    "id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "moment_key" TEXT NOT NULL,
    "seen_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "consistency_moment_acks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "consistency_badges_challenge_id_idx" ON "consistency_badges"("challenge_id");

-- CreateIndex
CREATE INDEX "consistency_badges_student_id_week_start_idx" ON "consistency_badges"("student_id", "week_start");

-- CreateIndex
CREATE UNIQUE INDEX "consistency_badges_student_id_unique_key_key" ON "consistency_badges"("student_id", "unique_key");

-- CreateIndex
CREATE UNIQUE INDEX "push_tokens_token_key" ON "push_tokens"("token");

-- CreateIndex
CREATE INDEX "push_tokens_user_id_idx" ON "push_tokens"("user_id");

-- CreateIndex
CREATE INDEX "notification_logs_user_id_week_start_idx" ON "notification_logs"("user_id", "week_start");

-- CreateIndex
CREATE UNIQUE INDEX "notification_logs_user_id_dedup_key_key" ON "notification_logs"("user_id", "dedup_key");

-- CreateIndex
CREATE UNIQUE INDEX "consistency_moment_acks_student_id_moment_key_key" ON "consistency_moment_acks"("student_id", "moment_key");

-- CreateIndex
CREATE INDEX "consistency_weekly_results_student_id_week_start_idx" ON "consistency_weekly_results"("student_id", "week_start" DESC);

-- AddForeignKey
ALTER TABLE "consistency_badges" ADD CONSTRAINT "consistency_badges_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consistency_badges" ADD CONSTRAINT "consistency_badges_challenge_id_fkey" FOREIGN KEY ("challenge_id") REFERENCES "challenges"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_logs" ADD CONSTRAINT "notification_logs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "consistency_moment_acks" ADD CONSTRAINT "consistency_moment_acks_student_id_fkey" FOREIGN KEY ("student_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

