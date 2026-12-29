const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");

const { randomUUID } = require("crypto");

async function main() {
  const client = new S3Client({
    region: process.env.S3_REGION || "us-east-1",
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY,
      secretAccessKey: process.env.S3_SECRET_KEY,
    },
  });

  const bucket = process.env.S3_BUCKET;
  const storagePath = `system-tests/${randomUUID()}.txt`;
  const originalContent = `ROADX RustFS integration test: ${new Date().toISOString()}`;

  let uploaded = false;

  try {
    await client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: storagePath,
      Body: originalContent,
      ContentType: "text/plain",
    }));

    uploaded = true;
    console.log("1. Upload successful.");

    const response = await client.send(new GetObjectCommand({
      Bucket: bucket,
      Key: storagePath,
    }));

    const downloadedContent = await response.Body.transformToString();

    if (downloadedContent !== originalContent) {
      throw new Error("Downloaded content does not match uploaded content.");
    }

    console.log("2. Download successful.");
    console.log("3. Content verification successful.");

    await client.send(new DeleteObjectCommand({
      Bucket: bucket,
      Key: storagePath,
    }));

    uploaded = false;
    console.log("4. Temporary test object deleted.");
    console.log("Storage integration test passed.");
  } finally {
    if (uploaded) {
      await client.send(new DeleteObjectCommand({
        Bucket: bucket,
        Key: storagePath,
      })).catch(() => {});
    }

    client.destroy();
  }
}

main().catch((error) => {
  console.error("Storage integration test failed:", error.message);
  process.exitCode = 1;
});
