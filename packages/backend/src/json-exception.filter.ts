import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
} from "@nestjs/common";
import { Response } from "express";

/**
 * Ensures all errors are returned as JSON, never HTML.
 */
@Catch()
export class JsonExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message = "Internal server error";
    let code: string | undefined; // for a page that answers one refusal differently from the rest

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === "string") {
        message = res;
      } else if (typeof res === "object" && res !== null) {
        message = (res as any).message ?? message;
        if (typeof (res as any).code === "string") code = (res as any).code;
      }
    } else if (exception instanceof Error) {
      message = exception.message;
    }

    response.status(status).json({ error: message, ...(code ? { code } : {}) });
  }
}
