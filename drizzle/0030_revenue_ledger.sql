CREATE TABLE "revenue_adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reservation_number" text NOT NULL,
	"apartment" text NOT NULL,
	"booked_month" text NOT NULL,
	"relates_to_month" text NOT NULL,
	"gbv" numeric NOT NULL,
	"ota_commission" numeric NOT NULL,
	"payment_fee" numeric NOT NULL,
	"reason_code" text NOT NULL,
	"note" text,
	"change_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "revenue_basis" (
	"reservation_number" text NOT NULL,
	"version" integer NOT NULL,
	"inputs" jsonb NOT NULL,
	"inputs_hash" text NOT NULL,
	"gbv" numeric NOT NULL,
	"ota_commission" numeric NOT NULL,
	"payment_fee" numeric NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "revenue_basis_reservation_number_version_pk" PRIMARY KEY("reservation_number","version")
);
--> statement-breakpoint
CREATE TABLE "revenue_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reservation_number" text NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source" text NOT NULL,
	"basis_version_from" integer NOT NULL,
	"inputs_after" jsonb NOT NULL,
	"inputs_hash_after" text NOT NULL,
	"field_diff" jsonb NOT NULL,
	"delta" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" text,
	"decision_note" text,
	"adjustment_ids" text[]
);
--> statement-breakpoint
CREATE TABLE "revenue_months" (
	"month" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"closed_at" timestamp with time zone,
	"closed_by" text,
	"note" text,
	"totals" jsonb,
	"checksum" text
);
--> statement-breakpoint
CREATE TABLE "revenue_nights" (
	"reservation_number" text NOT NULL,
	"apartment" text NOT NULL,
	"stay_date" date NOT NULL,
	"month" text NOT NULL,
	"channel" text NOT NULL,
	"kind" text NOT NULL,
	"stay_night" boolean NOT NULL,
	"gbv" numeric NOT NULL,
	"ota_commission" numeric NOT NULL,
	"payment_fee" numeric NOT NULL,
	"net_sales" numeric GENERATED ALWAYS AS (gbv - ota_commission - payment_fee) STORED,
	"basis_version" integer NOT NULL,
	"written_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "revenue_nights_reservation_number_apartment_stay_date_pk" PRIMARY KEY("reservation_number","apartment","stay_date")
);
--> statement-breakpoint
CREATE INDEX "revenue_adjustments_booked_month_idx" ON "revenue_adjustments" USING btree ("booked_month");--> statement-breakpoint
CREATE INDEX "revenue_changes_status_idx" ON "revenue_changes" USING btree ("status");--> statement-breakpoint
CREATE INDEX "revenue_changes_reservation_idx" ON "revenue_changes" USING btree ("reservation_number");--> statement-breakpoint
CREATE INDEX "revenue_nights_month_idx" ON "revenue_nights" USING btree ("month");--> statement-breakpoint
CREATE INDEX "revenue_nights_stay_date_idx" ON "revenue_nights" USING btree ("stay_date");--> statement-breakpoint
-- ── Durability guards (hand-written; drizzle-kit does not model triggers) ──
-- See docs/durable-revenue-plan.md. A closed month's nights are frozen, the
-- basis and adjustment logs are append-only, a closed month can never be
-- reopened, a decided change is final, and no ledger table can be TRUNCATEd.
CREATE FUNCTION revenue_month_is_closed(m text) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM revenue_months WHERE month = m AND status = 'closed')
$$;
--> statement-breakpoint
CREATE FUNCTION revenue_nights_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND revenue_month_is_closed(to_char(OLD.stay_date, 'YYYY-MM')) THEN
    RAISE EXCEPTION 'revenue_nights: % is closed; correct it with a revenue_adjustments row', to_char(OLD.stay_date, 'YYYY-MM');
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.month IS DISTINCT FROM to_char(NEW.stay_date, 'YYYY-MM') THEN
      RAISE EXCEPTION 'revenue_nights: month % does not match stay_date %', NEW.month, NEW.stay_date;
    END IF;
    IF revenue_month_is_closed(NEW.month) THEN
      RAISE EXCEPTION 'revenue_nights: % is closed; correct it with a revenue_adjustments row', NEW.month;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER revenue_nights_guard BEFORE INSERT OR UPDATE OR DELETE ON revenue_nights
FOR EACH ROW EXECUTE FUNCTION revenue_nights_guard();
--> statement-breakpoint
CREATE FUNCTION revenue_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: rows are append-only (% refused)', TG_TABLE_NAME, TG_OP;
END
$$;
--> statement-breakpoint
CREATE TRIGGER revenue_basis_append_only BEFORE UPDATE OR DELETE ON revenue_basis
FOR EACH ROW EXECUTE FUNCTION revenue_append_only();
--> statement-breakpoint
CREATE TRIGGER revenue_adjustments_append_only BEFORE UPDATE OR DELETE ON revenue_adjustments
FOR EACH ROW EXECUTE FUNCTION revenue_append_only();
--> statement-breakpoint
CREATE FUNCTION revenue_months_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'revenue_months: % is closed and can never be reopened, changed or deleted', OLD.month;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER revenue_months_guard BEFORE UPDATE OR DELETE ON revenue_months
FOR EACH ROW EXECUTE FUNCTION revenue_months_guard();
--> statement-breakpoint
CREATE FUNCTION revenue_changes_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'revenue_changes: rows are never deleted';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'revenue_changes: % is already %; a decided change is final', OLD.id, OLD.status;
  END IF;
  IF (NEW.id, NEW.reservation_number, NEW.detected_at, NEW.source, NEW.basis_version_from,
      NEW.inputs_after, NEW.inputs_hash_after, NEW.field_diff, NEW.delta)
     IS DISTINCT FROM
     (OLD.id, OLD.reservation_number, OLD.detected_at, OLD.source, OLD.basis_version_from,
      OLD.inputs_after, OLD.inputs_hash_after, OLD.field_diff, OLD.delta) THEN
    RAISE EXCEPTION 'revenue_changes: only the decision fields of a pending change may be set';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER revenue_changes_guard BEFORE UPDATE OR DELETE ON revenue_changes
FOR EACH ROW EXECUTE FUNCTION revenue_changes_guard();
--> statement-breakpoint
CREATE FUNCTION revenue_no_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: TRUNCATE refused; the revenue ledger is never wiped', TG_TABLE_NAME;
END
$$;
--> statement-breakpoint
CREATE TRIGGER revenue_nights_no_truncate BEFORE TRUNCATE ON revenue_nights FOR EACH STATEMENT EXECUTE FUNCTION revenue_no_truncate();
--> statement-breakpoint
CREATE TRIGGER revenue_basis_no_truncate BEFORE TRUNCATE ON revenue_basis FOR EACH STATEMENT EXECUTE FUNCTION revenue_no_truncate();
--> statement-breakpoint
CREATE TRIGGER revenue_months_no_truncate BEFORE TRUNCATE ON revenue_months FOR EACH STATEMENT EXECUTE FUNCTION revenue_no_truncate();
--> statement-breakpoint
CREATE TRIGGER revenue_adjustments_no_truncate BEFORE TRUNCATE ON revenue_adjustments FOR EACH STATEMENT EXECUTE FUNCTION revenue_no_truncate();
--> statement-breakpoint
CREATE TRIGGER revenue_changes_no_truncate BEFORE TRUNCATE ON revenue_changes FOR EACH STATEMENT EXECUTE FUNCTION revenue_no_truncate();
