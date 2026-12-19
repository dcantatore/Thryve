CREATE TABLE `external_sources` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`tokenHash` text NOT NULL,
	`createdAt` text NOT NULL,
	`revokedAt` text,
	`lastPostAt` text,
	`sensors` text DEFAULT '[]' NOT NULL,
	`model` text,
	`intervalS` real,
	`calibrated` text DEFAULT '{}' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `external_sources_tokenHash_unique` ON `external_sources` (`tokenHash`);