ALTER TABLE "test_runs" ADD COLUMN "request" jsonb;--> statement-breakpoint
ALTER TABLE "test_runs" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "test_runs" ADD COLUMN "error" text;