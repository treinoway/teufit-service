-- Private contact phone of every user, in E.164 (src/helpers/phone.js).
ALTER TABLE "users" ADD COLUMN "phone" TEXT;

-- One-time copy of the legacy socials_networks.whatsapp into users.phone, with the rules of normalizePhone:
-- a leading "+" keeps the country code (1-9 then 7 to 14 more digits); without it, leading zeros are dropped and
-- 10 or 11 local digits get +55; anything else stays null. Idempotent: only users whose phone is still null change.
-- backfill:phone:start
WITH legacy AS (
    SELECT
        s."user_id",
        regexp_replace(s."whatsapp", '^[[:space:]]+', '') LIKE '+%' AS "has_country_code",
        regexp_replace(s."whatsapp", '[^0-9]', '', 'g') AS "digits"
    FROM "socials_networks" s
    JOIN "users" u ON u."id" = s."user_id"
    WHERE u."phone" IS NULL AND s."whatsapp" IS NOT NULL
),
normalized AS (
    SELECT
        "user_id",
        CASE
            WHEN "has_country_code" THEN
                CASE WHEN "digits" ~ '^[1-9][0-9]{7,14}$' THEN '+' || "digits" END
            WHEN length(regexp_replace("digits", '^0+', '')) IN (10, 11) THEN
                '+55' || regexp_replace("digits", '^0+', '')
        END AS "phone"
    FROM legacy
)
UPDATE "users" u
SET "phone" = n."phone"
FROM normalized n
WHERE u."id" = n."user_id" AND u."phone" IS NULL AND n."phone" IS NOT NULL;
-- backfill:phone:end
