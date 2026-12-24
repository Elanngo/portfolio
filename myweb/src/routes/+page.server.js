import { env as privateEnv } from '$env/dynamic/private';
import { env as publicEnv } from '$env/dynamic/public';
import { fail } from '@sveltejs/kit';
import { createHmac } from 'node:crypto';

const LIMITS = {
	name: 100,
	email: 254,
	company: 120,
	message: 2000
};

const RATE_LIMIT = {
	maxSubmissions: 5,
	windowSeconds: 60 * 60
};

const RECAPTCHA_MIN_SCORE = 0.5;

function readField(formData, key) {
	const value = formData.get(key);
	return typeof value === 'string' ? value.trim() : '';
}

function missingConfiguration(names) {
	return names.filter((name) => !privateEnv[name]);
}

async function checkRateLimit(clientAddress) {
	const redisUrl = privateEnv.UPSTASH_REDIS_REST_URL?.replace(/\/+$/, '');
	const redisToken = privateEnv.UPSTASH_REDIS_REST_TOKEN;
	if (!redisUrl || !redisToken) {
		throw new Error('Upstash rate-limit configuration is missing.');
	}

	const addressHash = createHmac('sha256', redisToken).update(clientAddress).digest('hex');
	const key = `contact:rate:${addressHash}`;
	const script = [
		'local count = redis.call("INCR", KEYS[1])',
		'if count == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end',
		'return {count, redis.call("TTL", KEYS[1])}'
	].join('\n');

	const response = await fetch(`${redisUrl}/pipeline`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${redisToken}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify([['EVAL', script, '1', key, String(RATE_LIMIT.windowSeconds)]])
	});

	if (!response.ok) {
		throw new Error(`Upstash rate-limit request failed with HTTP ${response.status}.`);
	}

	const [commandResult] = await response.json();
	if (commandResult?.error || !Array.isArray(commandResult?.result)) {
		throw new Error('Upstash returned an invalid rate-limit response.');
	}

	const [count, ttl] = commandResult.result.map(Number);
	if (!Number.isFinite(count) || !Number.isFinite(ttl)) {
		throw new Error('Upstash returned an invalid rate-limit count.');
	}

	return {
		allowed: count <= RATE_LIMIT.maxSubmissions,
		retryAfterSeconds: Math.max(ttl, 1)
	};
}

async function verifyRecaptcha(token, hostname) {
	const secret = privateEnv.RECAPTCHA_SECRET_KEY;
	if (!secret || !token) return false;

	const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: new URLSearchParams({ secret, response: token })
	});

	if (!response.ok) {
		throw new Error(`reCAPTCHA verification failed with HTTP ${response.status}.`);
	}

	const result = await response.json();
	return (
		result.success === true &&
		result.action === 'contact' &&
		result.hostname === hostname &&
		typeof result.score === 'number' &&
		result.score >= RECAPTCHA_MIN_SCORE
	);
}

async function sendEmail({ name, email, company, message }) {
	const response = await fetch('https://api.resend.com/emails', {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${privateEnv.RESEND_API_KEY}`,
			'Content-Type': 'application/json'
		},
		body: JSON.stringify({
			from: privateEnv.CONTACT_FROM_EMAIL,
			to: [privateEnv.CONTACT_TO_EMAIL],
			reply_to: email,
			subject: 'Portfolio contact form submission',
			text: [
				`Name: ${name}`,
				`Email: ${email}`,
				`Company: ${company || 'N/A'}`,
				'',
				message
			].join('\n')
		})
	});

	if (!response.ok) {
		throw new Error(`Resend email request failed with HTTP ${response.status}.`);
	}
}

async function sendTelegram({ name, email, company, message }) {
	const response = await fetch(
		`https://api.telegram.org/bot${privateEnv.TELEGRAM_BOT_TOKEN}/sendMessage`,
		{
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				chat_id: privateEnv.TELEGRAM_CHAT_ID,
				text: [
					'New Contact Submission',
					`Name: ${name}`,
					`Email: ${email}`,
					`Company: ${company || 'N/A'}`,
					'',
					`Message: ${message}`
				].join('\n')
			})
		}
	);

	const result = await response.json();
	if (!response.ok || result.ok !== true) {
		throw new Error(`Telegram request failed with HTTP ${response.status}.`);
	}
}

export function load() {
	return {
		recaptchaSiteKey: publicEnv.PUBLIC_RECAPTCHA_SITE_KEY ?? ''
	};
}

export const actions = {
	default: async ({ request, getClientAddress, url }) => {
		const formData = await request.formData();
		const name = readField(formData, 'name');
		const email = readField(formData, 'email');
		const company = readField(formData, 'company');
		const message = readField(formData, 'message');

		if (readField(formData, 'botcheck')) {
			return fail(400, { error: 'Submission rejected.' });
		}

		if (!name || !email || !message) {
			return fail(400, {
				error: 'Name, email, and message are required.',
				values: { name, email, company, message }
			});
		}

		if (
			name.length > LIMITS.name ||
			email.length > LIMITS.email ||
			company.length > LIMITS.company ||
			message.length > LIMITS.message
		) {
			return fail(400, {
				error: 'One or more fields exceed the allowed length.',
				values: { name, email, company, message }
			});
		}

		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
			return fail(400, {
				error: 'Please enter a valid email address.',
				values: { name, email, company, message }
			});
		}

		const requiredConfiguration = missingConfiguration([
			'RECAPTCHA_SECRET_KEY',
			'UPSTASH_REDIS_REST_URL',
			'UPSTASH_REDIS_REST_TOKEN',
			'RESEND_API_KEY',
			'CONTACT_TO_EMAIL',
			'CONTACT_FROM_EMAIL',
			'TELEGRAM_BOT_TOKEN',
			'TELEGRAM_CHAT_ID'
		]);

		if (!publicEnv.PUBLIC_RECAPTCHA_SITE_KEY || requiredConfiguration.length > 0) {
			console.error('Contact form is missing required server configuration.');
			return fail(503, {
				error: 'The contact form is temporarily unavailable. Please email me directly.'
			});
		}

		let quota;
		try {
			quota = await checkRateLimit(getClientAddress());
		} catch (error) {
			console.error('Contact rate-limit check failed:', error);
			return fail(503, {
				error: 'The contact form is temporarily unavailable. Please email me directly.'
			});
		}

		if (!quota.allowed) {
			return fail(429, {
				error: 'Too many submissions. Please try again later.',
				retryAfterSeconds: quota.retryAfterSeconds
			});
		}

		let captchaValid;
		try {
			captchaValid = await verifyRecaptcha(
				readField(formData, 'recaptchaToken'),
				url.hostname
			);
		} catch (error) {
			console.error('reCAPTCHA verification request failed:', error);
			return fail(503, {
				error: 'Verification is temporarily unavailable. Please try again later.'
			});
		}

		if (!captchaValid) {
			return fail(403, {
				error: 'We could not verify this submission. Please try again or email me directly.'
			});
		}

		const [emailResult, telegramResult] = await Promise.allSettled([
			sendEmail({ name, email, company, message }),
			sendTelegram({ name, email, company, message })
		]);

		if (emailResult.status === 'rejected') {
			console.error('Contact email delivery failed:', emailResult.reason);
		}
		if (telegramResult.status === 'rejected') {
			console.error('Telegram contact notification failed:', telegramResult.reason);
		}

		if (emailResult.status === 'rejected' && telegramResult.status === 'rejected') {
			return fail(502, {
				error: 'We could not send your message. Please email me directly.'
			});
		}

		if (emailResult.status === 'rejected') {
			return fail(502, {
				error: 'I received a notification, but email delivery failed. Please email me directly.'
			});
		}

		if (telegramResult.status === 'rejected') {
			return fail(502, {
				error: 'Your email was sent, but I could not receive the secondary notification. Please do not resubmit.'
			});
		}

		return { success: true };
	}
};
