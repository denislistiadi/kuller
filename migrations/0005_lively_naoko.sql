CREATE TABLE `webhook_events` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`direction` text NOT NULL,
	`provider_type` text NOT NULL,
	`external_event_id` text NOT NULL,
	`message_id` text,
	`event_type` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT "webhook_events_direction_valid" CHECK("webhook_events"."direction" IN ('inbound', 'outbound')),
	CONSTRAINT "webhook_events_provider_type_valid" CHECK("webhook_events"."provider_type" IN ('mock_wa', 'fonnte', 'waba', 'email_webhook')),
	CONSTRAINT "webhook_events_status_valid" CHECK("webhook_events"."status" IN ('PROCESSED', 'DUPLICATE', 'FAILED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `webhook_events_provider_external_id_unique` ON `webhook_events` (`provider_type`,`external_event_id`);--> statement-breakpoint
CREATE INDEX `webhook_events_tenant_created_id_idx` ON `webhook_events` (`tenant_id`,`created_at`,`id`);