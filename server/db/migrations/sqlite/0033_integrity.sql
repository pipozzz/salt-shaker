CREATE TABLE `falco_event` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer NOT NULL,
	`received_at` integer NOT NULL,
	`minion` text NOT NULL,
	`hostname` text NOT NULL,
	`rule` text NOT NULL,
	`priority` text NOT NULL,
	`output` text NOT NULL,
	`fields` text,
	`tags` text,
	`source` text,
	`notified` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE INDEX `falco_event_at` ON `falco_event` (`at`);--> statement-breakpoint
CREATE INDEX `falco_event_minion` ON `falco_event` (`minion`);--> statement-breakpoint
CREATE TABLE `ingest_token` (
	`name` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `integrity_item` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`minion` text NOT NULL,
	`check_id` text NOT NULL,
	`item` text NOT NULL,
	`detail` text NOT NULL,
	`state` text NOT NULL,
	`first_seen` integer NOT NULL,
	`last_seen` integer NOT NULL,
	`gone_at` integer,
	`jid` text,
	`accepted_by` text,
	`accepted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `integrity_item_key` ON `integrity_item` (`minion`,`check_id`,`item`);--> statement-breakpoint
CREATE INDEX `integrity_item_state` ON `integrity_item` (`state`);--> statement-breakpoint
CREATE TABLE `integrity_minion` (
	`minion` text PRIMARY KEY NOT NULL,
	`checked_at` integer NOT NULL,
	`jid` text,
	`error` text,
	`baseline_at` integer
);
