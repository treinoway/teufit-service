-- AlterTable: per-trainer switch that makes the requests sent from now on ask for evolution photos. Existing rows stay off.
ALTER TABLE "student_feedback_configs" ADD COLUMN "photos_enabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: snapshot of the switch on each request. Requests already sent never asked for photos.
ALTER TABLE "student_feedback_requests" ADD COLUMN "requests_photos" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "student_feedback_photos" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "pose" TEXT NOT NULL,
    "file_key" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "student_feedback_photos_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "student_feedback_photos_request_id_pose_key" ON "student_feedback_photos"("request_id", "pose");

-- AddForeignKey
ALTER TABLE "student_feedback_photos" ADD CONSTRAINT "student_feedback_photos_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "student_feedback_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
