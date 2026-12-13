import { BadRequestException } from '@nestjs/common';
import { diskStorage } from 'multer';
import { extname } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { uploadsPath } from '../../../common/upload/storage-paths';
import { MAX_UPLOAD_BYTES } from '../../../common/upload/upload-limits';

// Service-desk attachments — shared by the client portal (raise / reply)
// and the tenant side (reply / internal note), so both sides store and
// validate files identically.

export const MAX_TICKET_ATTACHMENTS = 5;

// Files are served back from the public /uploads folder, so anything a
// browser would run as a page or a script (or an operating system would
// run as a program) is refused. Documents, images, spreadsheets, archives
// and the like are all fine.
const BLOCKED_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.js',
  '.mjs',
  '.exe',
  '.msi',
  '.bat',
  '.cmd',
  '.com',
  '.scr',
  '.sh',
  '.php',
  '.jar',
  '.vbs',
  '.ps1',
]);

export const ticketAttachmentOptions = {
  storage: diskStorage({
    destination: (_req, _file, cb) => {
      const p = uploadsPath('crm', 'tickets');
      if (!existsSync(p)) mkdirSync(p, { recursive: true });
      cb(null, p);
    },
    filename: (_req, file, cb) =>
      cb(null, `${uuidv4()}${extname(file.originalname).toLowerCase()}`),
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_TICKET_ATTACHMENTS },
  fileFilter: (
    _req: unknown,
    file: Express.Multer.File,
    cb: (error: Error | null, accept: boolean) => void,
  ) => {
    if (BLOCKED_EXTENSIONS.has(extname(file.originalname).toLowerCase())) {
      return cb(
        new BadRequestException(
          `"${file.originalname}" can't be attached — that file type isn't allowed.`,
        ),
        false,
      );
    }
    cb(null, true);
  },
};

export interface TicketAttachmentInput {
  name: string;
  fileUrl: string;
  size: number;
  mimeType: string;
}

export function toTicketAttachments(
  files?: Express.Multer.File[],
): TicketAttachmentInput[] {
  return (files ?? []).map((f) => ({
    name: f.originalname,
    fileUrl: `/uploads/crm/tickets/${f.filename}`,
    size: f.size,
    mimeType: f.mimetype,
  }));
}
