CREATE TABLE `derived_text` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`conversation` text NOT NULL,
	`message` text NOT NULL,
	`expires_at` integer NOT NULL,
	`sealed` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `derived_text_source` ON `derived_text` (`conversation`,`message`);--> statement-breakpoint
CREATE INDEX `derived_text_expiry` ON `derived_text` (`expires_at`);--> statement-breakpoint
ALTER TABLE `call_history` ADD `group_id` text;--> statement-breakpoint
CREATE INDEX `call_history_peer_recent` ON `call_history` (`peer_key`,`started_at`);
--> statement-breakpoint
DELETE FROM `settings` WHERE `key` GLOB 'marmot.opened.*' OR `key` GLOB 'marmot.translation.*' OR `key` GLOB 'marmot.openLaterSubmission.*';
--> statement-breakpoint
PRAGMA user_version = 7;
