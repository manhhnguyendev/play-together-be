import { Controller, HttpCode, HttpStatus, Inject, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiCreatedResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { IMAGE_STORAGE, type ImageStorage, type StoredImage } from '../../common/storage/image-storage';
import type { UploadedImage } from '../../common/storage/uploaded-image';
import { ImageUploadInterceptor } from './image-upload.interceptor';
import { UploadView } from './uploads.dto';

/**
 * The ceiling the parser accepts before the configured limit is consulted. It only exists to keep a
 * hostile request from buffering gigabytes into memory on a small server.
 */
const MEMORY_CEILING_BYTES = 20 * 1024 * 1024;

/**
 * Room for a person replacing a whole gallery in one sitting, with no headroom for a script.
 *
 * Read here rather than injected because `@Throttle` is static metadata: the guard looks the numbers up
 * on the handler at request time, so a ConfigService value would have to exist before the class exists.
 * `common/config/env.ts` validates and defaults the same key at boot, so a bad value still fails startup.
 */
const UPLOADS_PER_MINUTE = Number(process.env.UPLOADS_PER_MINUTE ?? 20);

@ApiTags('uploads')
@Controller('uploads')
export class UploadsController {
  constructor(@Inject(IMAGE_STORAGE) private readonly storage: ImageStorage) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  // Every accepted part is buffered in memory and then written, so an upload costs the server far more
  // than a JSON call. The global 120/min is tuned for reads; this is the ceiling for this route alone.
  @Throttle({ default: { limit: UPLOADS_PER_MINUTE, ttl: 60_000 } })
  @UseInterceptors(ImageUploadInterceptor('file', MEMORY_CEILING_BYTES))
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Upload one image file',
    description:
      'Writes the file through the active image storage driver and returns the URL to persist. ' +
      'Nothing is stored by this endpoint itself: the caller still decides where the URL goes ' +
      '(profile avatar, gallery image, charity logo).',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @ApiCreatedResponse({ type: UploadView })
  @ApiResponse({
    status: 429,
    description:
      `The ${UPLOADS_PER_MINUTE} uploads/minute ceiling on this route is spent. Uploads are throttled ` +
      'apart from ordinary reads because each accepted file is buffered and written to storage; the ' +
      'caller keeps the file and retries rather than losing the pick.',
  })
  upload(@UploadedFile() file?: UploadedImage): Promise<StoredImage> {
    return this.storage.saveImage(file);
  }
}
