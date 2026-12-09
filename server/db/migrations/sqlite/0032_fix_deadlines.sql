CREATE TABLE `vuln_fix` (
	`vuln_id` text NOT NULL,
	`minion` text NOT NULL,
	`since` integer NOT NULL,
	`warned_at` integer,
	`overdue_notified_at` integer,
	PRIMARY KEY(`vuln_id`, `minion`)
);
--> statement-breakpoint
CREATE INDEX `vuln_fix_minion` ON `vuln_fix` (`minion`);