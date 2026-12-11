// Creates the S3 bucket named by S3_BUCKET, for local development against an
// S3-compatible service. Production buckets are created out of band.
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";

const bucket = process.env.S3_BUCKET;
if (!bucket) {
  console.error("Set S3_BUCKET (and S3_ENDPOINT for a local service).");
  process.exit(1);
}
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT || undefined,
  region: process.env.S3_REGION || "us-east-1",
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
  requestChecksumCalculation: "WHEN_REQUIRED",
});
try {
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  console.log(`created bucket ${bucket}`);
} catch (error) {
  if (!/BucketAlready(OwnedByYou|Exists)/.test(error.name)) throw error;
  console.log(`bucket ${bucket} already exists`);
}
