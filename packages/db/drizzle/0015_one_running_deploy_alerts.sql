CREATE TABLE "alert_states" (
	"key" text PRIMARY KEY NOT NULL,
	"firing" boolean NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"notified_at" timestamp with time zone,
	"message" text NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
-- Two running deploys of one service and branch could exist before this index: keep the newest, end the rest.
UPDATE "deployments" SET "state" = 'failed', "error" = 'Ended: another deploy of this service was already running', "finished_at" = now()
WHERE "state" in ('queued', 'pulling', 'starting', 'healthy') AND "id" NOT IN (
	SELECT DISTINCT ON ("service_id", coalesce("branch", '')) "id" FROM "deployments"
	WHERE "state" in ('queued', 'pulling', 'starting', 'healthy')
	ORDER BY "service_id", coalesce("branch", ''), "created_at" DESC
);--> statement-breakpoint
CREATE UNIQUE INDEX "deployments_one_running" ON "deployments" USING btree ("service_id",coalesce("branch", '')) WHERE "deployments"."state" in ('queued', 'pulling', 'starting', 'healthy');