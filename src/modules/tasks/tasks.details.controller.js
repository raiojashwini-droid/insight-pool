const details = require('./tasks.details.service');
const prisma = require('../../config/db');
const { successResponse, errorResponse } = require('../../utils/response');

async function currentUser(req) {
    const { role, userId } = req.user;
    let { employeeId } = req.user;
    if (!employeeId && userId) {
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { employeeId: true } });
        employeeId = user?.employeeId;
    }
    return { role, userId, employeeId };
}

// Every handler answers with the refreshed task details
const handle = (action) => async (req, res) => {
    try {
        const user = await currentUser(req);
        await action(req, user);
        const data = await details.getDetails(req.params.id, user);
        return successResponse(res, data, 'OK');
    } catch (error) {
        return errorResponse(res, error.message, error.statusCode || 500);
    }
};

module.exports = {
    getDetails: handle(async () => {}),
    addSubtask: handle((req, user) => details.addSubtask(req.params.id, user, req.body?.title)),
    setSubtaskDone: handle((req, user) => details.setSubtaskDone(req.params.id, req.params.subtaskId, user, req.body?.isDone)),
    deleteSubtask: handle((req, user) => details.deleteSubtask(req.params.id, req.params.subtaskId, user)),
    addComment: handle((req, user) => details.addComment(req.params.id, user, req.body?.message)),
    markDone: handle((req, user) => details.markDone(req.params.id, user)),
    review: handle((req, user) => details.review(req.params.id, user, req.body?.decision, req.body?.message))
};
