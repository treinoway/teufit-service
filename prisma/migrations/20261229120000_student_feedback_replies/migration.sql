-- CreateTable: the trainer's single, editable reply to an answered student feedback. updated_at stays null until the first edit.
CREATE TABLE "student_feedback_replies" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "author_user_id" UUID,
    "text" TEXT NOT NULL,
    "seen_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6),

    CONSTRAINT "student_feedback_replies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "student_feedback_replies_request_id_key" ON "student_feedback_replies"("request_id");

-- AddForeignKey
ALTER TABLE "student_feedback_replies" ADD CONSTRAINT "student_feedback_replies_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "student_feedback_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_feedback_replies" ADD CONSTRAINT "student_feedback_replies_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
