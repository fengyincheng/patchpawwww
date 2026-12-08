CREATE TABLE "global_access_policies" (
	"id" text PRIMARY KEY NOT NULL,
	"allow_stranger_lv0" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "global_actor_permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"github_user_id" text NOT NULL,
	"login_cached" text,
	"tier" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "global_actor_permissions_user_uidx" UNIQUE("github_user_id"),
	CONSTRAINT "global_actor_permissions_tier_check" CHECK ("global_actor_permissions"."tier" IN ('blocked', 'lv0', 'lv1', 'lv2'))
);
--> statement-breakpoint
ALTER TABLE "repository_access_policies" ADD COLUMN "inherit_global" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_global_actor_perms_tier" ON "global_actor_permissions" USING btree ("tier");