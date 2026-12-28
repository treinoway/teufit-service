-- CreateEnum
CREATE TYPE "CollaborationStatus" AS ENUM ('PENDING', 'ACTIVE', 'DECLINED', 'EXPIRED', 'REVOKED', 'REMOVED', 'LEFT');

-- AlterTable
ALTER TABLE "ai_conversations" ADD COLUMN     "collaboration_id" UUID;

-- CreateTable
CREATE TABLE "trainer_collaborations" (
    "id" UUID NOT NULL,
    "owner_trainer_id" UUID NOT NULL,
    "collaborator_user_id" UUID,
    "email" TEXT NOT NULL,
    "status" "CollaborationStatus" NOT NULL DEFAULT 'PENDING',
    "permissions" JSONB NOT NULL DEFAULT '{}',
    "token_hash" TEXT,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "last_sent_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "send_count" INTEGER NOT NULL DEFAULT 1,
    "invited_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "accepted_at" TIMESTAMPTZ(6),
    "ended_at" TIMESTAMPTZ(6),
    "last_active_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6),

    CONSTRAINT "trainer_collaborations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "collaborator_activities" (
    "id" UUID NOT NULL,
    "collaboration_id" UUID NOT NULL,
    "owner_trainer_id" UUID NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "area" TEXT,
    "verb" TEXT,
    "route_pattern" TEXT,
    "params" JSONB,
    "student_id" UUID,
    "status_code" INTEGER,
    "event" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "collaborator_activities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "trainer_collaborations_token_hash_key" ON "trainer_collaborations"("token_hash");

-- CreateIndex
CREATE INDEX "trainer_collaborations_owner_trainer_id_status_idx" ON "trainer_collaborations"("owner_trainer_id", "status");

-- CreateIndex
CREATE INDEX "trainer_collaborations_owner_trainer_id_invited_at_idx" ON "trainer_collaborations"("owner_trainer_id", "invited_at");

-- CreateIndex
CREATE INDEX "trainer_collaborations_collaborator_user_id_status_idx" ON "trainer_collaborations"("collaborator_user_id", "status");

-- CreateIndex
CREATE INDEX "trainer_collaborations_email_status_idx" ON "trainer_collaborations"("email", "status");

-- CreateIndex
CREATE INDEX "collaborator_activities_collaboration_id_created_at_idx" ON "collaborator_activities"("collaboration_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "ai_conversations_user_id_collaboration_id_idx" ON "ai_conversations"("user_id", "collaboration_id");

-- AddForeignKey
ALTER TABLE "ai_conversations" ADD CONSTRAINT "ai_conversations_collaboration_id_fkey" FOREIGN KEY ("collaboration_id") REFERENCES "trainer_collaborations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trainer_collaborations" ADD CONSTRAINT "trainer_collaborations_owner_trainer_id_fkey" FOREIGN KEY ("owner_trainer_id") REFERENCES "trainers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trainer_collaborations" ADD CONSTRAINT "trainer_collaborations_collaborator_user_id_fkey" FOREIGN KEY ("collaborator_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "collaborator_activities" ADD CONSTRAINT "collaborator_activities_collaboration_id_fkey" FOREIGN KEY ("collaboration_id") REFERENCES "trainer_collaborations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Hand-written: one live (pending or active) collaboration per owner + email,
-- case-insensitive. Prisma cannot express partial expression indexes. Makes
-- concurrent duplicate invites race-safe (P2002 -> collaborator.invite.alreadyExists).
CREATE UNIQUE INDEX "trainer_collaborations_owner_email_live_key"
  ON "trainer_collaborations"("owner_trainer_id", lower("email"))
  WHERE "status" IN ('PENDING', 'ACTIVE');
