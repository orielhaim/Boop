CREATE TABLE `outgoing_messages` (
	`sequence` integer PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`sealed` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outgoing_messages_id_unique` ON `outgoing_messages` (`id`);
--> statement-breakpoint
PRAGMA user_version = 6;
