-- One row per iArnold message a trainer sent, for the daily message cap of the free trial and the message limit of the guarantee.
CREATE TABLE "ai_message_events" (
    "id" UUID NOT NULL,
    "trainer_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_message_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ai_message_events_trainer_id_created_at_idx" ON "ai_message_events"("trainer_id", "created_at");

ALTER TABLE "ai_message_events" ADD CONSTRAINT "ai_message_events_trainer_id_fkey" FOREIGN KEY ("trainer_id") REFERENCES "trainers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
