const GENERIC_ERROR = 'Something went wrong on the server. Please try again.';

// Words that only a technical error has: database, file paths, stack lines, network codes
const TECHNICAL = /prisma\.\w+|invalid `|unique constraint|foreign key|\bP\d{4}\b|ECONN|ETIMEDOUT|ENOENT|EACCES|ER_[A-Z_]+|SQLSTATE|sql syntax|\bat .+\(.+:\d+:\d+\)|[A-Za-z]:\\|\/(src|node_modules)\/|Cannot read propert|is not a function|is not defined|JSON at position|\n/i;

/**
 * What a person may read. A clear message ("Month is locked") is kept as it is.
 * A technical one (database, file path, stack) is logged here and replaced by a general message.
 */
const safeMessage = (message, statusCode) => {
    const text = typeof message === 'string' ? message : String((message && message.message) || '');
    if (TECHNICAL.test(text) || (statusCode >= 500 && text.length > 300)) {
        console.error('[Hidden error message]', text.slice(0, 2000));
        return statusCode >= 500 ? GENERIC_ERROR : 'The request could not be completed.';
    }
    return message;
};

/**
 * Standard Success Response
 * @param {Object} res - Express response object
 * @param {Object} data - Data to send
 * @param {string} message - Message to send
 * @param {number} statusCode - HTTP status code
 */
const successResponse = (res, data = null, message = 'Success', statusCode = 200) => {
    return res.status(statusCode).json({
        success: true,
        message,
        data,
    });
};

/**
 * Standard Error Response
 * @param {Object} res - Express response object
 * @param {string} message - Error message
 * @param {number} statusCode - HTTP status code
 */
const errorResponse = (res, message = 'Error', statusCode = 500) => {
    return res.status(statusCode).json({
        success: false,
        message: safeMessage(message, statusCode),
    });
};

module.exports = {
    successResponse,
    errorResponse,
    safeMessage,
};
