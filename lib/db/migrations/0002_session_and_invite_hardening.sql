CREATE TABLE IF NOT EXISTS "rate_limits" (
	"key" varchar(64) PRIMARY KEY NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"window_start" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "session_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "token_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "expires_at" timestamp;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_token_hash_unique" UNIQUE("token_hash");--> statement-breakpoint
UPDATE "invitations" SET "status" = 'expired' WHERE "status" = 'pending' AND "token_hash" IS NULL;
