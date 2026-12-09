ALTER TABLE "corporate_agreements" ALTER COLUMN "start_date" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "corporate_agreements" ALTER COLUMN "end_date" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "corporate_agreements" ALTER COLUMN "pricing_mode" DROP NOT NULL;