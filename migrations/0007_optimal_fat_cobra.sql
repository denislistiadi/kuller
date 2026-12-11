PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_delivery_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`message_id` text NOT NULL,
	`attempt_no` integer NOT NULL,
	`sender_id` text NOT NULL,
	`provider_type` text NOT NULL,
	`status` text NOT NULL,
	`latency_ms` integer NOT NULL,
	`error_summary` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "delivery_attempts_attempt_no_positive" CHECK("__new_delivery_attempts"."attempt_no" >= 1),
	CONSTRAINT "delivery_attempts_latency_ms_non_negative" CHECK("__new_delivery_attempts"."latency_ms" >= 0),
	CONSTRAINT "delivery_attempts_provider_type_valid" CHECK("__new_delivery_attempts"."provider_type" IN ('mock_wa', 'fonnte', 'waba', 'email_webhook', 'waha', 'resend')),
	CONSTRAINT "delivery_attempts_status_valid" CHECK("__new_delivery_attempts"."status" IN ('SUCCESS', 'RETRY_PACED', 'FAILED_PROVIDER', 'TIMEOUT'))
);
--> statement-breakpoint
INSERT INTO `__new_delivery_attempts`("id", "tenant_id", "message_id", "attempt_no", "sender_id", "provider_type", "status", "latency_ms", "error_summary", "created_at") SELECT "id", "tenant_id", "message_id", "attempt_no", "sender_id", "provider_type", "status", "latency_ms", "error_summary", "created_at" FROM `delivery_attempts`;--> statement-breakpoint
DROP TABLE `delivery_attempts`;--> statement-breakpoint
ALTER TABLE `__new_delivery_attempts` RENAME TO `delivery_attempts`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `delivery_attempts_tenant_message_attempt_idx` ON `delivery_attempts` (`tenant_id`,`message_id`,`attempt_no`);--> statement-breakpoint
CREATE INDEX `delivery_attempts_message_id_idx` ON `delivery_attempts` (`message_id`);