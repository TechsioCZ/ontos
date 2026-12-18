CREATE TABLE "core"."access_catalog_field_paths" (
	"capability_key" text,
	"catalog_snapshot_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"field_path" text,
	CONSTRAINT "access_catalog_field_paths_pk" PRIMARY KEY("catalog_snapshot_id","capability_key","field_path"),
	CONSTRAINT "access_catalog_field_path_ck" CHECK (length("field_path") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "core"."access_catalog_field_paths" ADD CONSTRAINT "access_catalog_field_paths_entry_fk" FOREIGN KEY ("catalog_snapshot_id","capability_key") REFERENCES "core"."access_catalog_entries"("catalog_snapshot_id","capability_key") ON DELETE RESTRICT;