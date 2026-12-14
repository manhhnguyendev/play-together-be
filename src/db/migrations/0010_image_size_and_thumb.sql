ALTER TABLE "user_images" ADD COLUMN "thumb_url" text;--> statement-breakpoint
ALTER TABLE "user_images" ADD COLUMN "size" integer DEFAULT 0 NOT NULL;