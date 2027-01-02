CREATE TABLE "ubuntu_status" (
	"cve" text NOT NULL,
	"release" text NOT NULL,
	"package" text NOT NULL,
	"status" text NOT NULL,
	"etag" text,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ubuntu_status_cve_release_package_pk" PRIMARY KEY("cve","release","package")
);
