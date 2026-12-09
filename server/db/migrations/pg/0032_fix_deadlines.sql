CREATE TABLE "vuln_fix" (
	"vuln_id" text NOT NULL,
	"minion" text NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"warned_at" timestamp with time zone,
	"overdue_notified_at" timestamp with time zone,
	CONSTRAINT "vuln_fix_vuln_id_minion_pk" PRIMARY KEY("vuln_id","minion")
);
--> statement-breakpoint
CREATE INDEX "vuln_fix_minion" ON "vuln_fix" USING btree ("minion");