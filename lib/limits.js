// Limits shared by the browser (instant feedback) and the API (enforcement).

export const DESCRIPTION_WORD_LIMIT = 1000;
// Generous character ceiling so 1,000 long words still fit, while bounding stored size.
export const DESCRIPTION_CHAR_LIMIT = 10000;
export const wordCount = (text) => (String(text || "").trim().match(/\S+/g) || []).length;
export const descriptionError = (text) => {
  const value = String(text || "");
  if (wordCount(value) > DESCRIPTION_WORD_LIMIT) return `Description must be ${DESCRIPTION_WORD_LIMIT} words or fewer (currently ${wordCount(value)}).`;
  if (value.length > DESCRIPTION_CHAR_LIMIT) return `Description must be ${DESCRIPTION_CHAR_LIMIT.toLocaleString("en-GB")} characters or fewer.`;
  return "";
};

// Attachments: only these image and document formats are accepted, each with its own size cap.
// SVG and HTML are deliberately excluded because they can carry scripts.
const MB = 1024 * 1024;
export const ATTACHMENT_RULES = {
  image: { label: "Images", extensions: ["jpg", "jpeg", "png", "gif", "webp"], maxBytes: 2 * MB },
  document: { label: "Documents and ZIP", extensions: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "zip"], maxBytes: 4 * MB },
};
export const ATTACHMENT_ACCEPT = Object.values(ATTACHMENT_RULES).flatMap((rule) => rule.extensions.map((ext) => "." + ext)).join(",");
export const ATTACHMENT_HINT = Object.values(ATTACHMENT_RULES)
  .map((rule) => `${rule.label} (${rule.extensions.map((ext) => ext.toUpperCase()).join(", ")}) up to ${rule.maxBytes / MB} MB`)
  .join(" · ");
const extensionOf = (name) => (String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "");
export const attachmentKind = (name) => Object.keys(ATTACHMENT_RULES).find((kind) => ATTACHMENT_RULES[kind].extensions.includes(extensionOf(name))) || "";
// Returns "" when the file is allowed, otherwise a message for the user.
export const attachmentError = (file) => {
  const name = file?.name || "";
  const kind = attachmentKind(name);
  if (!kind) return `"${name || "File"}" is not an allowed format. Allowed: ${ATTACHMENT_HINT}.`;
  const rule = ATTACHMENT_RULES[kind];
  if (!file.size) return `"${name}" is empty.`;
  if (file.size > rule.maxBytes) return `"${name}" is ${(file.size / MB).toFixed(1)} MB. ${rule.label} must be ${rule.maxBytes / MB} MB or smaller; use Add link for bigger files.`;
  // A browser-declared type that contradicts the extension (e.g. an executable renamed to .png) is refused.
  const type = String(file.type || "").toLowerCase();
  if (kind === "image" && type && !type.startsWith("image/")) return `"${name}" does not look like an image file.`;
  if (kind === "document" && (type.startsWith("image/") || type.startsWith("video/") || type.startsWith("audio/") || /javascript|html|x-msdownload|x-sh/.test(type))) return `"${name}" does not look like a document file.`;
  return "";
};

// Files attached to meeting tasks: images, videos and documents up to 400 MB each, uploaded straight to
// storage. Images and videos open in the app; documents open in a new tab.
export const TASK_FILE_MAX_BYTES = 400 * MB;
export const TASK_FILE_TYPES = {
  image: ["jpg", "jpeg", "png", "gif", "webp"],
  video: ["mp4", "mov", "m4v", "webm", "ogv"],
  document: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "zip"],
};
export const TASK_FILE_ACCEPT = Object.values(TASK_FILE_TYPES).flat().map((ext) => "." + ext).join(",");
export const taskFileKind = (name) => Object.keys(TASK_FILE_TYPES).find((kind) => TASK_FILE_TYPES[kind].includes(extensionOf(name))) || "";
// { name, size, type } → "" when allowed, otherwise a message for the user.
export const taskFileError = ({ name, size, type }) => {
  const kind = taskFileKind(name);
  if (!kind) return `"${name || "File"}" is not a supported format. Use an image (JPG, PNG, GIF, WebP), a video (MP4, MOV, WebM) a document (PDF, Word, Excel, PowerPoint, TXT, CSV) or a ZIP file.`;
  if (!size) return `"${name}" is empty.`;
  if (size > TASK_FILE_MAX_BYTES) return `"${name}" is ${Math.round(size / MB)} MB. Files can be up to 400 MB.`;
  const declared = String(type || "").toLowerCase();
  if (kind === "image" && declared && !declared.startsWith("image/")) return `"${name}" does not look like an image.`;
  if (kind === "video" && declared && !declared.startsWith("video/") && declared !== "application/octet-stream") return `"${name}" does not look like a video.`;
  if (kind === "document" && /^(image|video|audio)\/|javascript|html|x-msdownload|x-sh/.test(declared)) return `"${name}" does not look like a document.`;
  return "";
};

// Magic-byte check so a renamed file cannot pass as an allowed format. Text formats have no signature.
export const fileSignatureOk = (name, buf) => {
  const ext = String(name || "").toLowerCase().split(".").pop();
  const hex = buf.subarray(0, 12).toString("hex");
  const ascii = buf.subarray(0, 12).toString("latin1");
  if (["jpg", "jpeg"].includes(ext)) return hex.startsWith("ffd8ff");
  if (ext === "png") return hex.startsWith("89504e470d0a1a0a");
  if (ext === "gif") return ascii.startsWith("GIF87a") || ascii.startsWith("GIF89a");
  if (ext === "webp") return ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WEBP";
  if (ext === "pdf") return ascii.startsWith("%PDF");
  if (["docx", "xlsx", "pptx"].includes(ext)) return hex.startsWith("504b0304");
  if (ext === "zip") return hex.startsWith("504b0304") || hex.startsWith("504b0506");
  if (["doc", "xls", "ppt"].includes(ext)) return hex.startsWith("d0cf11e0a1b11ae1");
  if (["txt", "csv"].includes(ext)) return !buf.subarray(0, 4096).includes(0);
  if (["mp4", "m4v", "mov"].includes(ext)) return ["ftyp", "moov", "mdat", "wide", "free", "skip", "pnot"].includes(ascii.slice(4, 8));
  if (ext === "webm") return hex.startsWith("1a45dfa3");
  if (ext === "ogv") return ascii.startsWith("OggS");
  return false;
};
