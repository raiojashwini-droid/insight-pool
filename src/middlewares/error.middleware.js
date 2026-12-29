const { errorResponse } = require('../utils/response');
const logger = require('../utils/logger');

const errorMiddleware = (err, req, res, next) => {
    logger.error(err.message, err.stack);

    // Prisma unique constraint error
    if (err.code === 'P2002') {
        const target = err.meta?.target || '';
        if (target.includes('email')) {
            return errorResponse(res, 'Employee with this email is already invited or exists.', 400);
        }
        return errorResponse(res, `Duplicate field value: ${target}`, 400);
    }

    // Zod validation error
    if (err.name === 'ZodError') {
        const message = err.errors.map(e => {
            const path = e.path.join(': ');
            if (e.code === 'invalid_string' && e.validation === 'email') {
                return `Invalid email format`;
            }
            return `${path}: ${e.message}`;
        }).join(', ');
        return errorResponse(res, message, 400);
    }

    // The record is gone or is still in use by another record
    if (err.code === 'P2025') {
        return errorResponse(res, 'This record was not found.', 404);
    }
    if (err.code === 'P2003') {
        return errorResponse(res, 'This record is linked to other data. Remove or change that first.', 409);
    }

    // JWT error
    if (err.name === 'JsonWebTokenError') {
        return errorResponse(res, 'Invalid token. Please log in again!', 401);
    }

    if (err.name === 'TokenExpiredError') {
        return errorResponse(res, 'Your token has expired! Please log in again.', 401);
    }

    // Default error
    const statusCode = err.statusCode || 500;
    // errorResponse hides technical text (database, file paths) from the person; it stays in the log above
    const message = err.message || 'Internal Server Error';

    errorResponse(res, message, statusCode);
};

module.exports = errorMiddleware;
