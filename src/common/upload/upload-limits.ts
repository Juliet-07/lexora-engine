// One place for the size ceiling on uploaded documents.
//
// Users must be able to attach documents of any practical size, so the old
// per-feature caps (2–50 MB, which turned good files away) are gone and every
// document upload shares this single ceiling. It is deliberately very high:
// it exists only so one runaway upload can't exhaust the server, not to turn
// real documents away. Raise or lower it here, in one place.
//
// Pictures (profile photos, logos, newsletter and CMS images) keep their own
// small limits because they are shown inline and must stay light.
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB per file

// Profile pictures / avatars.
export const MAX_PICTURE_BYTES = 10 * 1024 * 1024; // 10 MB
