const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} = require("@aws-sdk/client-s3");

const {
  getSignedUrl,
} = require("@aws-sdk/s3-request-presigner");

const endpoint = process.env.S3_ENDPOINT;
const publicEndpoint = process.env.S3_PUBLIC_ENDPOINT;
const bucket = process.env.S3_BUCKET;
const accessKeyId = process.env.S3_ACCESS_KEY;
const secretAccessKey = process.env.S3_SECRET_KEY;
const region = process.env.S3_REGION || "us-east-1";

if (!endpoint || !publicEndpoint || !bucket || !accessKeyId || !secretAccessKey) {
  throw new Error("Required S3 storage environment variables are not configured.");
}

const credentials = {
  accessKeyId,
  secretAccessKey,
};

const internalClient = new S3Client({
  region,
  endpoint,
  forcePathStyle: true,
  credentials,
});

const publicSigningClient = new S3Client({
  region,
  endpoint: publicEndpoint,
  forcePathStyle: true,
  credentials,
  requestChecksumCalculation: "WHEN_REQUIRED",
});

async function createUploadUrl({
  storagePath,
  mimeType,
  expiresIn = 300,
}) {
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: storagePath,
    ContentType: mimeType,
  });

  const uploadUrl = await getSignedUrl(publicSigningClient, command, {
    expiresIn,
  });

  return {
    uploadUrl,
    storagePath,
    expiresIn,
  };
}

async function createDownloadUrl({
  storagePath,
  expiresIn = 300,
}) {
  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: storagePath,
  });

  const downloadUrl = await getSignedUrl(publicSigningClient, command, {
    expiresIn,
  });

  return {
    downloadUrl,
    expiresIn,
  };
}

async function deleteObject(storagePath) {
  await internalClient.send(
    new DeleteObjectCommand({
      Bucket: bucket,
      Key: storagePath,
    })
  );
}

async function objectExists(storagePath) {
  try {
    await internalClient.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: storagePath,
      })
    );

    return true;
  } catch (error) {
    if (
      error.name === "NotFound" ||
      error.name === "NoSuchKey" ||
      error.$metadata?.httpStatusCode === 404
    ) {
      return false;
    }

    throw error;
  }
}

async function getObjectMetadata(storagePath) {
  try {
    const result = await internalClient.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: storagePath,
      })
    );

    return {
      contentLength: result.ContentLength,
      contentType: result.ContentType,
    };
  } catch (error) {
    if (
      error.name === "NotFound" ||
      error.name === "NoSuchKey" ||
      error.$metadata?.httpStatusCode === 404
    ) {
      return null;
    }

    throw error;
  }
}
async function uploadObject({
  storagePath,
  body,
  mimeType,
}) {
  await internalClient.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: storagePath,
      Body: body,
      ContentType: mimeType,
    })
  );

  return { storagePath };
}

module.exports = {
  createUploadUrl,
  createDownloadUrl,
  deleteObject,
  objectExists,
  getObjectMetadata,
  uploadObject,
};

