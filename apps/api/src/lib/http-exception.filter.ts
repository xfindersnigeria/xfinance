import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';

/** Plain-language text for unexpected (non-HttpException) errors. */
function friendlyMessage(exception: unknown): string {
  const code = (exception as any)?.code;
  if (code === 'P2002') return 'That already exists. Please use a different value.';
  if (code === 'P2003') return 'This record is linked to other data, so the action cannot be completed.';
  if (code === 'P2025') return 'That record could not be found. It may have been removed.';
  return 'Something went wrong on our side. Please try again, and contact support if it keeps happening.';
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    // Deliberate HttpExceptions keep their message. Anything else (database
    // errors, bugs) is logged in full below but never shown to the user raw.
    const message =
      exception instanceof HttpException
        ? exception.getResponse()
        : { message: friendlyMessage(exception) };

    this.logger.error(
      `HTTP Status: ${status} Error Message: ${JSON.stringify(message)}`,
      exception instanceof HttpException ? exception.stack : String(exception),
    );

    response.status(status).json({
      statusCode: status,
      success: false,
      timestamp: new Date().toISOString(),
      path: request.url,
      error: message,
    });
  }
}
