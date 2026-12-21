-- Students imported from another system's export (PrimeCoaching) by an admin trainer, before any invite is sent.
CREATE TABLE "imported_students" (
    "id" UUID NOT NULL,
    "trainer_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "full_name" TEXT,
    "first_name" TEXT,
    "last_name" TEXT,
    "plan" TEXT,
    "external_status" TEXT,
    "expiration_date" DATE,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'not_invited',
    "invite_id" UUID,
    "invite_error" TEXT,
    "invited_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6),

    CONSTRAINT "imported_students_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "imported_students_trainer_id_created_at_idx" ON "imported_students"("trainer_id", "created_at");

CREATE UNIQUE INDEX "imported_students_trainer_id_email_key" ON "imported_students"("trainer_id", "email");

ALTER TABLE "imported_students" ADD CONSTRAINT "imported_students_trainer_id_fkey" FOREIGN KEY ("trainer_id") REFERENCES "trainers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
