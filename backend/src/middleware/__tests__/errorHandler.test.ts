import type { NextFunction, Request, Response } from 'express';
import { errorHandler } from '../errorHandler';

function createRes() {
  const res: Partial<Response> & { statusCode?: number; body?: unknown } = {};
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res as Response;
  });
  res.json = jest.fn((body: unknown) => {
    res.body = body;
    return res as Response;
  });
  return res as Response & { statusCode?: number; body?: unknown };
}

function invoke(err: unknown) {
  const req = {} as Request;
  const res = createRes();
  const next = jest.fn() as NextFunction;
  errorHandler(err, req, res, next);
  return { res, next };
}

describe('errorHandler parser errors', () => {
  it('maps payload-too-large errors to 413 with the shared envelope', () => {
    const err = Object.assign(new Error('request entity too large'), {
      status: 413,
      type: 'entity.too.large',
    });

    const { res, next } = invoke(err);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(413);
    expect(res.body).toEqual(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({
          code: expect.any(String),
          message: expect.any(String),
        }),
      }),
    );
  });

  it('maps invalid JSON parse errors to 400 with the shared envelope', () => {
    const err = Object.assign(new SyntaxError('Unexpected token in JSON'), {
      status: 400,
      type: 'entity.parse.failed',
    });

    const { res, next } = invoke(err);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.body).toEqual(
      expect.objectContaining({
        success: false,
        error: expect.objectContaining({
          code: expect.any(String),
          message: expect.any(String),
        }),
      }),
    );
  });
});
