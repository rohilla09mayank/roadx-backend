const {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
} = require("@aws-sdk/client-s3");

async function main() {
  const bucket = process.env.S3_BUCKET;
  const endpoint = process.env.S3_ENDPOINT;
  const accessKeyId = process.env.S3_ACCESS_KEY;
  const secretAccessKey = process.env.S3_SECRET_KEY;

  if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error("Required S3 environment variables are missing.");
  }

  const client = new S3Client({
    region: process.env.S3_REGION || "us-east-1",
    endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });

  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    console.log(`Bucket "${bucket}" already exists.`);
  } catch (error) {
    const status = error.$metadata?.httpStatusCode;

    if (status !== 404 && error.name !== "NotFound" && error.name !== "NoSuchBucket") {
      throw error;
    }

    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    console.log(`Bucket "${bucket}" created successfully.`);
  } finally {
    client.destroy();
  }
}

main().catch((error) => {
  console.error("Bucket initialization failed:", error.message);
  process.exitCode = 1;
});
