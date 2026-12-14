CREATE TABLE "adopted_stacks" (
	"name" text PRIMARY KEY NOT NULL,
	"path" text NOT NULL,
	"domain" text,
	"domains" text[] DEFAULT '{}'::text[] NOT NULL,
	"containers" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"gone" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
