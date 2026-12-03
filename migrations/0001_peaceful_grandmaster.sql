CREATE TABLE `channel_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`purpose` text NOT NULL,
	`priority` integer NOT NULL,
	`sender_id` text NOT NULL,
	`enabled` integer DEFAULT 1 NOT NULL,
	FOREIGN KEY (`sender_id`) REFERENCES `senders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `channel_routes_tenant_purpose_priority_unique` ON `channel_routes` (`tenant_id`,`purpose`,`priority`);--> statement-breakpoint
CREATE INDEX `channel_routes_tenant_purpose_idx` ON `channel_routes` (`tenant_id`,`purpose`);--> statement-breakpoint
CREATE TABLE `senders` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`provider_type` text NOT NULL,
	`sender_identifier` text NOT NULL,
	`credentials_enc` text NOT NULL,
	`base_delay_ms` integer DEFAULT 3000 NOT NULL,
	`jitter_ms` integer DEFAULT 4000 NOT NULL,
	`daily_cap` integer DEFAULT 100 NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `senders_tenant_id_idx` ON `senders` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `senders_tenant_created_id_idx` ON `senders` (`tenant_id`,`created_at`,`id`);