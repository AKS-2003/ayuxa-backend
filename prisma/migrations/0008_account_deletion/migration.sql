-- Account deletion in Ayuxa Connect wipes the family account's own data, and the
-- next sign-up with the same number starts completely fresh (no automatic
-- re-link to the old patient). These two objects support that.
ALTER TABLE "family_accounts" ADD COLUMN "selfLinkSuppressed" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "ayuxa_deleted_family_phones" (
    "phone" TEXT NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ayuxa_deleted_family_phones_pkey" PRIMARY KEY ("phone")
);
