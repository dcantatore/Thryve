CREATE TABLE `nursery_pods` (
	`slot` integer PRIMARY KEY NOT NULL,
	`plant` text,
	`plantedAt` text,
	`status` text DEFAULT 'empty' NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`targetSlot` integer,
	`trigger` text,
	`triggerSlot` integer,
	`triggerDate` text,
	`updatedAt` text NOT NULL
);
