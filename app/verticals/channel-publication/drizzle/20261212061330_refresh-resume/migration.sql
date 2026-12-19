ALTER TABLE "channel_publication"."owner_position" ADD COLUMN "resume_cursors" jsonb DEFAULT '{}' NOT NULL;
--> statement-breakpoint
GRANT UPDATE ("resume_cursors") ON TABLE "channel_publication"."owner_position" TO "ontos_runtime";
