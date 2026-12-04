CREATE TABLE `audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`action` text NOT NULL,
	`entity` text NOT NULL,
	`entity_id` text NOT NULL,
	`before_json` text,
	`after_json` text,
	`request_id` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `audit_logs_tenant_created_id_idx` ON `audit_logs` (`tenant_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `ledger_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`message_id` text,
	`entry_type` text NOT NULL,
	`amount` integer NOT NULL,
	`balance_after` integer NOT NULL,
	`request_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenant_wallets`(`tenant_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ledger_entries_amount_positive" CHECK("ledger_entries"."amount" > 0),
	CONSTRAINT "ledger_entries_balance_after_non_negative" CHECK("ledger_entries"."balance_after" >= 0),
	CONSTRAINT "ledger_entries_message_id_required_for_mutations" CHECK("ledger_entries"."entry_type" = 'TOPUP' OR "ledger_entries"."message_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX `ledger_entries_tenant_id_idx` ON `ledger_entries` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `ledger_entries_tenant_created_id_idx` ON `ledger_entries` (`tenant_id`,`created_at`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_entries_tenant_message_type_unique` ON `ledger_entries` (`tenant_id`,`message_id`,`entry_type`);--> statement-breakpoint
CREATE UNIQUE INDEX `ledger_entries_tenant_message_terminal_unique` ON `ledger_entries` (`tenant_id`,`message_id`) WHERE "ledger_entries"."entry_type" IN ('SETTLE', 'RELEASE');--> statement-breakpoint
CREATE TABLE `tenant_wallets` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`available_credits` integer DEFAULT 0 NOT NULL,
	`reserved_credits` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "tenant_wallets_available_credits_non_negative" CHECK("tenant_wallets"."available_credits" >= 0),
	CONSTRAINT "tenant_wallets_reserved_credits_non_negative" CHECK("tenant_wallets"."reserved_credits" >= 0)
);
