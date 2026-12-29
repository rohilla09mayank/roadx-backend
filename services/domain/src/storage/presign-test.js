const { randomUUID } = require("crypto");
const {
  createUploadUrl,
  createDownloadUrl,
  deleteObject,
} = require("./s3-client");

async function main() {
  if (process.argv[2] === "--delete") {
    await deleteObject(process.argv[3]);
    console.log("Temporary test object deleted.");
    return;
  }

  const storagePath = `system-tests/${randomUUID()}.txt`;

  const upload = await createUploadUrl({
    storagePath,
    mimeType: "text/plain",
    expiresIn: 300,
  });

  const download = await createDownloadUrl({
    storagePath,
    expiresIn: 300,
  });

  console.log(JSON.stringify({
    storagePath,
    uploadUrl: upload.uploadUrl,
    downloadUrl: download.downloadUrl,
  }));
}

main().catch((error) => {
  console.error("Presigned URL test failed:", error.message);
  process.exitCode = 1;
});
