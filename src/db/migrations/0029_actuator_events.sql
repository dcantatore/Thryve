CREATE TABLE `actuator_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ts` text NOT NULL,
	`actuator` text NOT NULL,
	`level` real
);
--> statement-breakpoint
CREATE INDEX `actuator_events_actuator_ts` ON `actuator_events` (`actuator`,`ts`);