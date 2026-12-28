CREATE TABLE "price_adjustments" (
	"id" serial PRIMARY KEY NOT NULL,
	"batch_id" text NOT NULL,
	"action" text NOT NULL,
	"unit_id" text NOT NULL,
	"listing_id" text NOT NULL,
	"stay_date" date NOT NULL,
	"mode" text,
	"value" numeric,
	"override" jsonb,
	"price_before" numeric,
	"price_target" numeric,
	"price_after" numeric,
	"beds24_after" numeric,
	"status" text NOT NULL,
	"refreshed_at" timestamp with time zone,
	"pushed_at" timestamp with time zone,
	"push_id" text,
	"push_status" text,
	"error" text,
	"reason" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "search_checks" (
	"id" serial PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"source" text NOT NULL,
	"captured_by" text,
	"check_in" date NOT NULL,
	"nights" integer NOT NULL,
	"adults" integer NOT NULL,
	"lead_days" integer NOT NULL,
	"field_reported" integer,
	"field_loaded" integer,
	"field_prices" jsonb,
	"apt_prices" jsonb,
	"ours" jsonb,
	"top" jsonb,
	"featured_count" integer,
	"captured_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "price_adjustments_batch_idx" ON "price_adjustments" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "price_adjustments_listing_date_idx" ON "price_adjustments" USING btree ("listing_id","stay_date");--> statement-breakpoint
CREATE INDEX "price_adjustments_created_idx" ON "price_adjustments" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "search_checks_stay_idx" ON "search_checks" USING btree ("check_in","nights","adults","captured_at");--> statement-breakpoint
CREATE INDEX "search_checks_captured_idx" ON "search_checks" USING btree ("captured_at");