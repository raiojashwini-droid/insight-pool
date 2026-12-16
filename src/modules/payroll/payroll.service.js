const prisma = require('../../config/db');
const { mergeIntervals, subtractIntervals } = require('../../utils/timesheetCalc');
const { sendMail } = require('../../utils/email.service');

/**
 * Get payroll summary for an organization
 */
const getPayrollSummary = async (organizationId, params = {}) => {
    const { userId, teamId, startDate, endDate } = params;
    
    // Default: current month
    const now = new Date();
    const start = startDate ? new Date(startDate) : new Date(now.getFullYear(), now.getMonth(), 1);
    start.setHours(0, 0, 0, 0);
    const end = endDate ? new Date(endDate) : new Date();
    end.setHours(23, 59, 59, 999);

    const employeeWhere = { organizationId, role: { not: 'ADMIN' } };
    if (userId) {
        delete employeeWhere.role;
        employeeWhere.id = userId;
    } else if (teamId) {
        employeeWhere.teamId = teamId;
    }

    const startStr = start.toISOString().split('T')[0];
    const endStr = end.toISOString().split('T')[0];

    const employees = await prisma.employee.findMany({
        where: employeeWhere,
        include: {
            attendance: {
                where: { date: { gte: start, lte: end } }
            },
            manualTimeEntries: {
                where: {
                    startTime: { gte: start },
                    endTime: { lte: end }
                }
            },
            activityLogs: {
                where: {
                    activityType: 'BREAK',
                    timestamp: { gte: start, lte: end }
                }
            },
            timesheets: {
                where: {
                    status: 'APPROVED',
                    weekStart: { gte: startStr, lte: endStr }
                }
            }
        }
    });

    let totalGross = 0;
    let totalHours = 0;
    let approvedGross = 0;
    let approvedHours = 0;
    
    employees.forEach(emp => {
        const hasApprovedTimesheets = emp.timesheets && emp.timesheets.length > 0;

        if (hasApprovedTimesheets) {
            // Authoritative: Use approved timesheet hours & pay
            const tsHours = emp.timesheets.reduce((acc, t) => acc + (t.totalMinutes / 60), 0);
            const tsPay = emp.timesheets.reduce((acc, t) => acc + t.totalPay, 0);

            approvedHours += tsHours;
            approvedGross += tsPay;
            totalHours += tsHours;
            totalGross += tsPay;
        } else {
            // Unapproved fallback: interval deduplication & break deduction
            const workIntervals = [];
            (emp.attendance || []).forEach(a => {
                const s = new Date(a.clockIn).getTime();
                const e = a.clockOut ? new Date(a.clockOut).getTime() : now.getTime();
                if (e > s) workIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() !== 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) workIntervals.push([s, e]);
                }
            });

            const breakIntervals = [];
            (emp.activityLogs || []).forEach(b => {
                const s = new Date(b.timestamp).getTime();
                const durationSec = b.duration || 0;
                const e = s + (durationSec * 1000);
                if (e > s) breakIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() === 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) breakIntervals.push([s, e]);
                }
            });

            const mergedWork = mergeIntervals(workIntervals);
            const mergedBreaks = mergeIntervals(breakIntervals);
            const netWork = subtractIntervals(mergedWork, mergedBreaks);

            const netSeconds = netWork.reduce((acc, [s, e]) => acc + (e - s), 0) / 1000;
            const empHours = netSeconds / 3600;
            const empPay = empHours * (emp.hourlyRate || 0);

            totalHours += empHours;
            totalGross += empPay;
        }
    });

    const avgRate = employees.length > 0
        ? employees.reduce((acc, e) => acc + (e.hourlyRate || 0), 0) / employees.length
        : 0;

    // Calculate real monthly earnings trend for the last 6 months from Prisma database records
    const trendStart = new Date(now.getFullYear(), now.getMonth() - 5, 1);
    trendStart.setHours(0, 0, 0, 0);
    const trendEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    const trendStartStr = trendStart.toISOString().split('T')[0];
    const trendEndStr = trendEnd.toISOString().split('T')[0];

    const trendTimesheets = await prisma.timesheet.findMany({
        where: {
            status: 'APPROVED',
            weekStart: { gte: trendStartStr, lte: trendEndStr },
            employee: employeeWhere
        }
    });

    const monthlyTrends = [];
    for (let i = 5; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
        const mStart = new Date(d.getFullYear(), d.getMonth(), 1);
        const mEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
        const mLabel = d.toLocaleString('en-US', { month: 'short' });

        const mTimesheets = trendTimesheets.filter(t => {
            const td = new Date(t.weekStart);
            return td >= mStart && td <= mEnd;
        });

        let mPay = mTimesheets.reduce((acc, t) => acc + (t.totalPay || 0), 0);
        let mHours = mTimesheets.reduce((acc, t) => acc + ((t.totalMinutes || 0) / 60), 0);

        if (i === 0 && mPay === 0) {
            mPay = totalGross;
            mHours = totalHours;
        }

        monthlyTrends.push({
            month: mLabel,
            earnings: Math.round(mPay * 100) / 100,
            hours: Math.round(mHours * 10) / 10
        });
    }

    const prevMonthEarnings = monthlyTrends[4]?.earnings || 0;
    const currMonthEarnings = monthlyTrends[5]?.earnings || 0;
    const computedTrend = prevMonthEarnings > 0
        ? Math.round(((currMonthEarnings - prevMonthEarnings) / prevMonthEarnings) * 1000) / 10
        : 0;

    return {
        totalPayroll: Math.round(totalGross * 100) / 100,
        approvedPayroll: Math.round(approvedGross * 100) / 100,
        pendingPayroll: Math.round((totalGross - approvedGross) * 100) / 100,
        totalHours: Math.round(totalHours * 100) / 100,
        approvedHours: Math.round(approvedHours * 100) / 100,
        avgHourlyRate: Math.round(avgRate * 10) / 10,
        staffCount: employees.length,
        trend: computedTrend,
        avgRateTrend: 0,
        monthlyTrends
    };
};

/**
 * Get payroll records (timesheet + payslip data) for all employees in org
 */
const getPayrollRecords = async (organizationId, startDate, endDate, params = {}) => {
    const { userId, teamId } = params;
    
    // Default: current month
    const now = new Date();
    const start = startDate instanceof Date ? startDate : (startDate ? new Date(startDate) : new Date(now.getFullYear(), now.getMonth(), 1));
    start.setHours(0, 0, 0, 0);
    const end = endDate instanceof Date ? endDate : (endDate ? new Date(endDate) : new Date());
    end.setHours(23, 59, 59, 999);

    const employeeWhere = { organizationId, role: { not: 'ADMIN' } };
    if (userId) {
        delete employeeWhere.role;
        employeeWhere.id = userId;
    } else if (teamId) {
        employeeWhere.teamId = teamId;
    }

    const startStr = start.toISOString().split('T')[0];
    const endStr = end.toISOString().split('T')[0];

    const employees = await prisma.employee.findMany({
        where: employeeWhere,
        include: {
            attendance: {
                where: { date: { gte: start, lte: end } }
            },
            manualTimeEntries: {
                where: {
                    startTime: { gte: start },
                    endTime: { lte: end }
                }
            },
            activityLogs: {
                where: {
                    activityType: 'BREAK',
                    timestamp: { gte: start, lte: end }
                }
            },
            timesheets: {
                where: {
                    weekStart: { gte: startStr, lte: endStr }
                },
                orderBy: { weekStart: 'desc' }
            },
            team: { select: { name: true } }
        }
    });

    const periodLabel = `${start.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${end.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;

    return employees.map(emp => {
        const approvedTimesheets = (emp.timesheets || []).filter(t => t.status === 'APPROVED');
        const hasApprovedTimesheets = approvedTimesheets.length > 0;

        let totalHours = 0;
        let overtimeHours = 0;
        let grossPay = 0;
        let timesheetStatus = 'PENDING_APPROVAL';

        const rate = emp.hourlyRate || 0;

        if (hasApprovedTimesheets) {
            // Authoritative: Use approved timesheet hours & pay
            const totalMinutes = approvedTimesheets.reduce((acc, t) => acc + (t.totalMinutes || 0), 0);
            const otMinutes = approvedTimesheets.reduce((acc, t) => acc + (t.overtimeMinutes || 0), 0);
            totalHours = Math.round((totalMinutes / 60) * 100) / 100;
            overtimeHours = Math.round((otMinutes / 60) * 100) / 100;
            grossPay = Math.round(approvedTimesheets.reduce((acc, t) => acc + (t.totalPay || 0), 0) * 100) / 100;
            timesheetStatus = 'APPROVED';
        } else {
            // Unapproved calculation with interval deduplication & break deduction
            const workIntervals = [];
            (emp.attendance || []).forEach(a => {
                const s = new Date(a.clockIn).getTime();
                const e = a.clockOut ? new Date(a.clockOut).getTime() : now.getTime();
                if (e > s) workIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() !== 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) workIntervals.push([s, e]);
                }
            });

            const breakIntervals = [];
            (emp.activityLogs || []).forEach(b => {
                const s = new Date(b.timestamp).getTime();
                const durationSec = b.duration || 0;
                const e = s + (durationSec * 1000);
                if (e > s) breakIntervals.push([s, e]);
            });
            (emp.manualTimeEntries || []).forEach(m => {
                if (String(m.type || '').trim().toUpperCase() === 'BREAK') {
                    const s = new Date(m.startTime).getTime();
                    const e = new Date(m.endTime).getTime();
                    if (e > s) breakIntervals.push([s, e]);
                }
            });

            const mergedWork = mergeIntervals(workIntervals);
            const mergedBreaks = mergeIntervals(breakIntervals);
            const netWork = subtractIntervals(mergedWork, mergedBreaks);

            const netSeconds = netWork.reduce((acc, [s, e]) => acc + (e - s), 0) / 1000;
            totalHours = Math.round((netSeconds / 3600) * 100) / 100;

            const workDays = (emp.attendance && emp.attendance.length > 0) ? emp.attendance.length : 1;
            const regularSeconds = workDays * 8 * 3600;
            const overtimeSeconds = Math.max(0, netSeconds - regularSeconds);
            overtimeHours = Math.round((overtimeSeconds / 3600) * 100) / 100;

            const regularHours = Math.min(totalHours, Math.round((regularSeconds / 3600) * 100) / 100);
            grossPay = Math.round(((regularHours * rate) + (overtimeHours * rate * 1.5)) * 100) / 100;

            const latestTs = emp.timesheets && emp.timesheets[0];
            if (latestTs) {
                timesheetStatus = latestTs.status;
            } else {
                timesheetStatus = totalHours > 0 ? 'PENDING_APPROVAL' : 'NO_HOURS';
            }
        }

        // Tax deductions: 20%
        const deductions = Math.round(grossPay * 0.2 * 100) / 100;
        const netPay = Math.round((grossPay - deductions) * 100) / 100;

        return {
            id: emp.id,
            employee: emp.fullName,
            role: emp.role,
            team: emp.team?.name || 'No Team',
            avatar: `https://ui-avatars.com/api/?name=${encodeURIComponent(emp.fullName)}&background=random`,
            period: periodLabel,
            totalHours,
            overTime: overtimeHours,
            hourlyRate: rate,
            grossPay,
            deductions,
            netPay,
            status: timesheetStatus === 'APPROVED' ? 'Approved' : (totalHours > 0 ? 'Pending' : 'No Hours'),
            timesheetStatus,
        };
    });
};

const emailPayslip = async (organizationId, payload) => {
    const {
        employeeId,
        period = 'Current Period',
        totalHours = 0,
        overTime = 0,
        hourlyRate = 0,
        grossPay = 0,
        deductions = 0,
        netPay = 0,
        status = 'Pending'
    } = payload;

    const employee = await prisma.employee.findFirst({
        where: { id: employeeId, organizationId },
        include: { team: { select: { name: true } } }
    });

    if (!employee) {
        const err = new Error('Employee not found in organization');
        err.statusCode = 404;
        throw err;
    }

    if (!employee.email) {
        const err = new Error('Employee does not have an email address configured');
        err.statusCode = 400;
        throw err;
    }

    const fmt = (n) => Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const subject = `Payslip for ${period} — ${employee.fullName}`;
    const text = [
        `Hello ${employee.fullName},`,
        '',
        `Here is your payslip summary for ${period}:`,
        `Role: ${employee.role}${employee.team?.name ? ` (${employee.team.name})` : ''}`,
        `Hourly Rate: $${fmt(hourlyRate)}/hr`,
        `Total Hours: ${totalHours}h (Overtime: ${overTime}h)`,
        `Gross Pay: $${fmt(grossPay)}`,
        `Tax Deductions (20%): -$${fmt(deductions)}`,
        `Net Payable: $${fmt(netPay)}`,
        `Status: ${status}`
    ].join('\n');

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; border: 1px solid #e5ded2; border-radius: 12px; overflow: hidden; background: #fbf9f5; color: #29291f;">
            <div style="background: #161c14; color: #f5f1e9; padding: 20px 24px;">
                <h2 style="margin: 0; font-size: 18px;">Payslip Summary</h2>
                <p style="margin: 4px 0 0; font-size: 12px; color: #c9a96e;">${period}</p>
            </div>
            <div style="padding: 20px 24px;">
                <p style="margin-top: 0;">Hello <strong>${employee.fullName}</strong>,</p>
                <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin: 16px 0;">
                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; color: #777367;">Hourly Rate</td><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; text-align: right; font-weight: bold;">$${fmt(hourlyRate)}/hr</td></tr>
                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; color: #777367;">Total Hours</td><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; text-align: right; font-weight: bold;">${totalHours}h</td></tr>
                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; color: #777367;">Overtime</td><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; text-align: right; font-weight: bold;">${overTime}h</td></tr>
                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; color: #777367;">Gross Pay</td><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; text-align: right; font-weight: bold;">$${fmt(grossPay)}</td></tr>
                    <tr><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; color: #dc2626;">Tax Deductions (20%)</td><td style="padding: 8px 0; border-bottom: 1px solid #e5ded2; text-align: right; font-weight: bold; color: #dc2626;">-$${fmt(deductions)}</td></tr>
                    <tr><td style="padding: 12px 0; font-size: 15px; font-weight: bold;">Net Payable</td><td style="padding: 12px 0; text-align: right; font-size: 16px; font-weight: bold; color: #161c14;">$${fmt(netPay)}</td></tr>
                </table>
                <p style="font-size: 12px; color: #777367; margin-bottom: 0;">Status: <strong>${status}</strong></p>
            </div>
        </div>
    `;

    const mailResult = await sendMail({ to: employee.email, subject, text, html });

    // Persist notification so offline employees also see it
    await prisma.notification.create({
        data: {
            organizationId,
            title: `Payslip sent for ${period}`,
            description: `Net Payable: $${fmt(netPay)} (${totalHours}h)`,
            type: 'success',
            targetUserId: employee.id,
            metadata: JSON.stringify({ employeeId: employee.id, period, netPay, event: 'payslip-emailed' }),
            unread: true
        }
    }).catch(() => {});

    return {
        email: employee.email,
        sent: !!mailResult.sent,
        simulated: !!mailResult.simulated,
        error: mailResult.error || null
    };
};

module.exports = {
    getPayrollSummary,
    getPayrollRecords,
    emailPayslip
};
