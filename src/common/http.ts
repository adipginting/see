import { HttpException, HttpStatus } from '@nestjs/common';

/** Thin, exception-based equivalents of the old AppError constructors. */
export const notFound = () => new HttpException('Not Found', HttpStatus.NOT_FOUND);
export const forbidden = () => new HttpException('Forbidden', HttpStatus.FORBIDDEN);
export const badRequest = (m: string) => new HttpException(m, HttpStatus.BAD_REQUEST);
export const payloadTooLarge = () => new HttpException('Payload Too Large', HttpStatus.PAYLOAD_TOO_LARGE);
export const unsupportedMediaType = () => new HttpException('Unsupported Media Type', HttpStatus.UNSUPPORTED_MEDIA_TYPE);
