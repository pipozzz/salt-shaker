CREATE TABLE "falco_event" (
	"id" serial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"minion" text NOT NULL,
	"hostname" text NOT NULL,
	"rule" text NOT NULL,
	"priority" text NOT NULL,
	"output" text NOT NULL,
	"fields" text,
	"tags" text,
	"source" text,
	"notified" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ingest_token" (
	"name" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "integrity_item" (
	"id" serial PRIMARY KEY NOT NULL,
	"minion" text NOT NULL,
	"check_id" text NOT NULL,
	"item" text NOT NULL,
	"detail" text NOT NULL,
	"state" text NOT NULL,
	"first_seen" timestamp with time zone NOT NULL,
	"last_seen" timestamp with time zone NOT NULL,
	"gone_at" timestamp with time zone,
	"jid" text,
	"accepted_by" text,
	"accepted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "integrity_minion" (
	"minion" text PRIMARY KEY NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"jid" text,
	"error" text,
	"baseline_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "falco_event_at" ON "falco_event" USING btree ("at");--> statement-breakpoint
CREATE INDEX "falco_event_minion" ON "falco_event" USING btree ("minion");--> statement-breakpoint
CREATE UNIQUE INDEX "integrity_item_key" ON "integrity_item" USING btree ("minion","check_id","item");--> statement-breakpoint
CREATE INDEX "integrity_item_state" ON "integrity_item" USING btree ("state");