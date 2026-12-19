CREATE TABLE "adult_publishers" (
	"subject" text PRIMARY KEY NOT NULL,
	"adult" boolean DEFAULT true NOT NULL,
	"source" text NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL
);
