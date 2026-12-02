CREATE TABLE "gmail_scan_log" (
	"message_id" text NOT NULL,
	"item_key" text NOT NULL,
	"outcome" text NOT NULL,
	"invoice_id" text,
	"subject" text,
	"from_address" text,
	"note" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gmail_scan_log_message_id_item_key_pk" PRIMARY KEY("message_id","item_key")
);
