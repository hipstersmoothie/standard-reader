CREATE TABLE "publisher_spam" (
	"did" text PRIMARY KEY NOT NULL,
	"spam" boolean NOT NULL,
	"source" text NOT NULL,
	"spam_probability" double precision,
	"promotion_probability" double precision,
	"posts_judged" integer DEFAULT 0 NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
