CREATE TABLE `ubuntu_status` (
	`cve` text NOT NULL,
	`release` text NOT NULL,
	`package` text NOT NULL,
	`status` text NOT NULL,
	`etag` text,
	`fetched_at` integer NOT NULL,
	PRIMARY KEY(`cve`, `release`, `package`)
);
