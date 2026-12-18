CREATE TABLE "catalog"."standard_symbol_conversions" (
	"measured_quantity" text,
	"from_symbol" text,
	"to_symbol" text,
	"numerator" text NOT NULL,
	"denominator" text NOT NULL,
	CONSTRAINT "catalog_standard_symbol_conversions_pk" PRIMARY KEY("measured_quantity","from_symbol","to_symbol"),
	CONSTRAINT "catalog_standard_symbol_conversions_text_ck" CHECK ("measured_quantity" = btrim("measured_quantity") and length("measured_quantity") between 1 and 160
        and "from_symbol" = btrim("from_symbol") and length("from_symbol") between 1 and 80
        and "to_symbol" = btrim("to_symbol") and length("to_symbol") between 1 and 80
        and "from_symbol" <> "to_symbol"),
	CONSTRAINT "catalog_standard_symbol_conversions_ratio_ck" CHECK ("numerator" ~ '^(0|[1-9][0-9]{0,63})([.][0-9]{1,64})?$' and "numerator" !~ '^0([.]0+)?$'
        and "denominator" ~ '^(0|[1-9][0-9]{0,63})([.][0-9]{1,64})?$' and "denominator" !~ '^0([.]0+)?$')
);
--> statement-breakpoint
REVOKE ALL ON TABLE "catalog"."standard_symbol_conversions" FROM PUBLIC, ontos_runtime;
--> statement-breakpoint
GRANT SELECT ON TABLE "catalog"."standard_symbol_conversions" TO ontos_runtime;
--> statement-breakpoint
INSERT INTO "catalog"."standard_symbol_conversions" ("measured_quantity", "from_symbol", "to_symbol", "numerator", "denominator")
VALUES ('length', 'cm', 'mm', '10', '1'), ('length', 'mm', 'cm', '1', '10')
ON CONFLICT DO NOTHING;
