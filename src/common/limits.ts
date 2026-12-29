/** Uploads are capped at 25 MB + multipart overhead, enforced before decode. */
export const MAX_UPLOAD_BYTES = 26 * 1024 * 1024;
