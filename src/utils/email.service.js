const nodemailer = require('nodemailer');
const axios = require('axios');

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';

/**
 * Send through Brevo's HTTP API (used instead of SMTP when BREVO_API_KEY is set).
 */
async function sendViaBrevo(apiKey, from, { to, subject, html, text, attachments }) {
    // "Name <email>" or a plain address
    const match = from.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
    const sender = match
        ? { email: match[2].trim(), ...(match[1] ? { name: match[1].replace(/^"|"$/g, '') } : {}) }
        : { email: from };

    const recipients = (Array.isArray(to) ? to : String(to || '').split(','))
        .map((address) => address.trim())
        .filter(Boolean)
        .map((email) => ({ email }));

    const body = { sender, to: recipients, subject };
    if (html) body.htmlContent = html;
    if (text) body.textContent = text;
    if (attachments?.length) {
        body.attachment = attachments.map((a) => ({
            name: a.filename,
            content: Buffer.from(a.content).toString('base64'),
        }));
    }

    try {
        const { data } = await axios.post(BREVO_URL, body, {
            headers: { 'api-key': apiKey, accept: 'application/json' },
            timeout: 20000,
        });
        console.log(`[EmailService] Email sent via Brevo. MessageId: ${data?.messageId}`);
        return { sent: true, simulated: false, messageId: data?.messageId };
    } catch (err) {
        const reason = err.response?.data?.message || err.message;
        console.error(`[EmailService] Brevo failed to send email to ${to}:`, reason);
        return { sent: false, simulated: false, error: `Brevo: ${reason}` };
    }
}

function getSmtpConfig() {
    const host = (process.env.EMAIL_HOST || process.env.SMTP_HOST || '').trim();
    const user = (process.env.EMAIL_USER || process.env.SMTP_USER || '').trim();
    const rawPass = (process.env.EMAIL_PASS || process.env.SMTP_PASS || '').trim();
    const pass = host.toLowerCase().includes('gmail') ? rawPass.replace(/\s+/g, '') : rawPass;
    const port = parseInt(process.env.EMAIL_PORT || process.env.SMTP_PORT || '587', 10);
    const secureEnv = process.env.EMAIL_SECURE ?? process.env.SMTP_SECURE;
    const secure = secureEnv !== undefined && secureEnv !== '' ? secureEnv === 'true' : port === 465;

    return { host, user, pass, port, secure };
}

function createTransport() {
    const { host, user, pass, port, secure } = getSmtpConfig();
    if (!host) return null;

    // Check if user has dummy placeholder values
    const lowerUser = user.toLowerCase();
    const lowerPass = pass.toLowerCase();
    if (
        !user ||
        lowerUser.includes('your_email') ||
        !pass ||
        lowerPass.includes('your_app_password') ||
        lowerPass.includes('your_google_app_password')
    ) {
        return null;
    }

    return nodemailer.createTransport({
        host,
        port,
        secure,
        auth: {
            user,
            pass,
        },
    });
}

async function sendMail({ to, subject, html, text, attachments }) {
    const { user } = getSmtpConfig();
    const transport = createTransport();
    const rawFrom = (process.env.EMAIL_FROM || process.env.SMTP_FROM || '').trim();
    const from = (rawFrom && !rawFrom.toLowerCase().includes('your_email'))
        ? rawFrom
        : (user ? `Employee Monitoring <${user}>` : 'Employee Monitoring <noreply@localhost>');

    const brevoApiKey = (process.env.BREVO_API_KEY || '').trim();
    if (brevoApiKey) {
        return sendViaBrevo(brevoApiKey, from, { to, subject, html, text, attachments });
    }

    if (!transport) {
        // The simulated mail shows the whole message: only while developing, never in production logs
        if (process.env.NODE_ENV !== 'production') {
            console.log('\n================== EMAIL ALERT (Simulated / SMTP Not Configured) ==================');
            console.log(`From:    ${from}`);
            console.log(`To:      ${to}`);
            console.log(`Subject: ${subject}`);
            console.log(`Attachments: ${attachments ? attachments.map(a => a.filename).join(', ') : 'None'}`);
            console.log(`Body:\n${text || html}`);
            console.log('===================================================================================\n');
        }
        return { sent: false, simulated: true };
    }

    try {
        const info = await transport.sendMail({ from, to, subject, html, text, attachments });
        console.log(`[EmailService] Email sent successfully. MessageId: ${info.messageId}`);
        return { sent: true, simulated: false, messageId: info.messageId };
    } catch (err) {
        console.error(`[EmailService] Failed to send email:`, err.message);
        return { sent: false, simulated: false, error: err.message };
    }
}

/**
 * Send Inactivity / Idle Alert Email to Employee's Assigned Manager or Admin
 */
async function sendIdleAlertEmail({ employee, manager, idleDuration, taskId, timestamp }) {
    const managerEmail = manager?.email || process.env.ADMIN_ALERT_EMAIL || 'admin@gmail.com';
    const managerName = manager?.fullName || manager?.name || 'Manager';
    const employeeName = employee?.fullName || employee?.name || 'Employee';
    const employeeEmail = employee?.email || 'N/A';
    const teamName = employee?.team?.name || 'General Team';
    const idleMinutes = Math.round((idleDuration || 180) / 60);

    const subject = `⚠️ Inactivity Alert: ${employeeName} is Idle (${idleMinutes} mins)`;
    
    const html = `
    <!DOCTYPE html>
    <html>
    <head>
        <meta charset="utf-8">
        <style>
            body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; padding: 24px; margin: 0; }
            .container { max-width: 580px; margin: 0 auto; background: #ffffff; border-radius: 16px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05); }
            .header { background: #4f46e5; padding: 24px; color: #ffffff; text-align: left; }
            .header h1 { margin: 0; font-size: 20px; font-weight: 800; letter-spacing: -0.5px; }
            .badge { display: inline-block; background: rgba(255, 255, 255, 0.2); padding: 4px 10px; border-radius: 20px; font-size: 11px; font-weight: 700; text-transform: uppercase; margin-top: 8px; }
            .content { padding: 24px; }
            .alert-box { background: #fef2f2; border: 1px solid #fecaca; border-left: 4px solid #ef4444; border-radius: 10px; padding: 14px 16px; margin-bottom: 20px; }
            .alert-title { font-size: 13px; font-weight: 800; color: #991b1b; margin-bottom: 4px; }
            .alert-desc { font-size: 12px; color: #b91c1c; line-height: 1.5; margin: 0; }
            .details-table { width: 100%; border-collapse: collapse; margin-bottom: 24px; font-size: 13px; }
            .details-table td { padding: 10px 12px; border-bottom: 1px solid #f1f5f9; }
            .details-table td.label { font-weight: 700; color: #64748b; width: 38%; }
            .details-table td.value { font-weight: 800; color: #0f172a; }
            .btn { display: inline-block; background: #4f46e5; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 10px; font-size: 13px; font-weight: 700; text-align: center; }
            .footer { padding: 16px 24px; background: #f8fafc; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8; text-align: center; }
        </style>
    </head>
    <body>
        <div class="container">
            <div class="header">
                <h1>EMS Smart Inactivity Alert</h1>
                <div class="badge">Mouse & Keyboard Inactivity Detected</div>
            </div>
            <div class="content">
                <p style="font-size: 14px; margin-top: 0;">Hello <strong>${managerName}</strong>,</p>
                <div class="alert-box">
                    <div class="alert-title">Prolonged Inactivity Detected</div>
                    <p class="alert-desc">Employee <strong>${employeeName}</strong> has been inactive with no mouse or keyboard input for over <strong>${idleMinutes} minutes</strong>.</p>
                </div>

                <table class="details-table">
                    <tr>
                        <td class="label">Employee Name</td>
                        <td class="value">${employeeName}</td>
                    </tr>
                    <tr>
                        <td class="label">Email Address</td>
                        <td class="value">${employeeEmail}</td>
                    </tr>
                    <tr>
                        <td class="label">Department / Team</td>
                        <td class="value">${teamName}</td>
                    </tr>
                    <tr>
                        <td class="label">Linked Active Task</td>
                        <td class="value">${taskId || 'None (No active task linked)'}</td>
                    </tr>
                    <tr>
                        <td class="label">Idle Duration</td>
                        <td class="value" style="color: #ef4444;">${idleMinutes} minutes (${idleDuration} seconds)</td>
                    </tr>
                    <tr>
                        <td class="label">Detection Timestamp</td>
                        <td class="value">${new Date(timestamp).toLocaleString()}</td>
                    </tr>
                    <tr>
                        <td class="label">Detection Method</td>
                        <td class="value">Windows Native Inactivity (powerMonitor)</td>
                    </tr>
                </table>

                <div style="text-align: center; margin-top: 20px;">
                    <a href="${process.env.FRONTEND_URL || 'http://localhost:5173'}/admin/activities" class="btn" style="color:#ffffff;">
                        View Live Workforce Dashboard
                    </a>
                </div>
            </div>
            <div class="footer">
                Automated Security & Productivity Alert • Employee Performance Software
            </div>
        </div>
    </body>
    </html>
    `;

    return sendMail({
        to: managerEmail,
        subject,
        html,
        text: `Inactivity Alert: ${employeeName} has been idle for ${idleMinutes} minutes with no mouse/keyboard input. Timestamp: ${timestamp}. Active Task: ${taskId || 'None'}.`
    });
}

module.exports = { sendMail, sendIdleAlertEmail };