CREATE TABLE "fills" (
	"activity_id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"qty" double precision NOT NULL,
	"price" double precision NOT NULL,
	"time" timestamp with time zone NOT NULL,
	"checked" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pending_orders" ADD COLUMN "entry_order_id" text;--> statement-breakpoint
ALTER TABLE "positions" ADD COLUMN "entry_order_id" text;--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "entry_order_id" text;--> statement-breakpoint
ALTER TABLE "trades" ADD COLUMN "exit_order_id" text;