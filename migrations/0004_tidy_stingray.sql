CREATE TABLE `delivery_attempts` (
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
	CONSTRAINT "delivery_attempts_attempt_no_positive" CHECK("delivery_attempts"."attempt_no" >= 1),
	CONSTRAINT "delivery_attempts_latency_ms_non_negative" CHECK("delivery_attempts"."latency_ms" >= 0),
	CONSTRAINT "delivery_attempts_provider_type_valid" CHECK("delivery_attempts"."provider_type" IN ('mock_wa', 'fonnte', 'waba', 'email_webhook')),
	CONSTRAINT "delivery_attempts_status_valid" CHECK("delivery_attempts"."status" IN ('SUCCESS', 'RETRY_PACED', 'FAILED_PROVIDER', 'TIMEOUT'))
);
--> statement-breakpoint
CREATE INDEX `delivery_attempts_tenant_message_attempt_idx` ON `delivery_attempts` (`tenant_id`,`message_id`,`attempt_no`);--> statement-breakpoint
CREATE INDEX `delivery_attempts_message_id_idx` ON `delivery_attempts` (`message_id`);--> statement-breakpoint
CREATE TABLE `idempotency_keys` (
	`tenant_id` text NOT NULL,
	`idem_key` text NOT NULL,
	`request_hash` text NOT NULL,
	`response_status` integer NOT NULL,
	`response_body_json` text NOT NULL,
	`expires_at_ms` integer NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`tenant_id`, `idem_key`),
	CONSTRAINT "idempotency_keys_response_status_valid" CHECK("idempotency_keys"."response_status" BETWEEN 100 AND 599),
	CONSTRAINT "idempotency_keys_expires_at_ms_non_negative" CHECK("idempotency_keys"."expires_at_ms" >= 0)
);
--> statement-breakpoint
CREATE TABLE `messages` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`purpose` text NOT NULL,
	`recipient_hash` text NOT NULL,
	`recipient_masked` text NOT NULL,
	`recipient_enc` text,
	`payload_enc` text,
	`is_sensitive` integer NOT NULL,
	`status` text NOT NULL,
	`provider_message_id` text,
	`active_sender_id` text,
	`cost_credits` integer NOT NULL,
	`failure_code` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "messages_purpose_valid" CHECK("messages"."purpose" IN ('otp', 'notification')),
	CONSTRAINT "messages_status_valid" CHECK("messages"."status" IN ('QUEUED', 'PROCESSING', 'SENT', 'DELIVERED', 'FAILED')),
	CONSTRAINT "messages_is_sensitive_valid" CHECK("messages"."is_sensitive" IN (0, 1)),
	CONSTRAINT "messages_cost_credits_non_negative" CHECK("messages"."cost_credits" >= 0),
	CONSTRAINT "messages_sensitive_terminal_ciphertext_scrubbed" CHECK("messages"."is_sensitive" = 0 OR "messages"."status" NOT IN ('SENT', 'DELIVERED', 'FAILED') OR ("messages"."payload_enc" IS NULL AND "messages"."recipient_enc" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `messages_tenant_id_idx` ON `messages` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `messages_tenant_created_id_idx` ON `messages` (`tenant_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `messages_provider_message_id_idx` ON `messages` (`provider_message_id`);