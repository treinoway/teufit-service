-- Entry paid plan between FREE and PRO. Alone in this migration: PostgreSQL cannot use a new enum value in the transaction that adds it.
ALTER TYPE "PlatformPlanTier" ADD VALUE 'STARTER' BEFORE 'PRO';
