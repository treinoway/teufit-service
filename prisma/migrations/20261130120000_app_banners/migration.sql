-- CreateEnum
CREATE TYPE "AppBannerType" AS ENUM ('info', 'warning', 'danger', 'promo', 'feature');

-- CreateEnum
CREATE TYPE "AppBannerDismissPolicy" AS ENUM ('never', 'session', 'always');

-- CreateTable
CREATE TABLE "app_banners" (
    "id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "type" "AppBannerType" NOT NULL,
    "image_key" TEXT,
    "link_url" TEXT,
    "cta_label" TEXT,
    "dismiss_policy" "AppBannerDismissPolicy" NOT NULL,
    "profiles" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "plan_tiers" "PlatformPlanTier"[] DEFAULT ARRAY[]::"PlatformPlanTier"[],
    "start_date" DATE,
    "end_date" DATE,
    "order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),

    CONSTRAINT "app_banners_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_banner_dismissals" (
    "id" UUID NOT NULL,
    "banner_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_banner_dismissals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "app_banners_deleted_at_is_active_order_idx" ON "app_banners"("deleted_at", "is_active", "order");

-- CreateIndex
CREATE INDEX "app_banner_dismissals_user_id_idx" ON "app_banner_dismissals"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "app_banner_dismissals_banner_id_user_id_key" ON "app_banner_dismissals"("banner_id", "user_id");

-- AddForeignKey
ALTER TABLE "app_banners" ADD CONSTRAINT "app_banners_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_banner_dismissals" ADD CONSTRAINT "app_banner_dismissals_banner_id_fkey" FOREIGN KEY ("banner_id") REFERENCES "app_banners"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_banner_dismissals" ADD CONSTRAINT "app_banner_dismissals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
