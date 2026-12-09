ALTER TABLE "bot_state" ADD COLUMN "reset_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bot_state" ADD COLUMN "baseline_time" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bot_state" ADD COLUMN "baseline_equity" double precision;