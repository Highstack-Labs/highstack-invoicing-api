import { BadRequestException } from '@nestjs/common';
import type { MulterOptions } from '@nestjs/platform-express/multer/interfaces/multer-options.interface';
import { memoryStorage } from 'multer';

/** Subida de P12: en memoria (no toca el disco hasta autorizar y validar). */
export const certificateUploadOptions: MulterOptions = {
  storage: memoryStorage(),
  fileFilter: (_req, file, cb) => {
    if (file.originalname.toLowerCase().endsWith('.p12')) {
      cb(null, true);
    } else {
      cb(new BadRequestException('Solo se permiten archivos .p12'), false);
    }
  },
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB
    files: 1,
  },
};
