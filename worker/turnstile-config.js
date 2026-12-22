export const TURNSTILE_TEST_SECRET = '1x0000000000000000000000000000000AA';

export function isLoopbackHostname(hostname) {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(hostname);
}

export function turnstileConfig(env, hostname) {
  const testMode = env.TURNSTILE_TEST_MODE === 'true' && isLoopbackHostname(hostname);
  const secret = testMode ? TURNSTILE_TEST_SECRET : env.TURNSTILE_SECRET_KEY?.trim();
  return { testMode, secret: !testMode && secret === TURNSTILE_TEST_SECRET ? '' : secret };
}

export function validTurnstileResult(result, { hostname, testMode, action }) {
  if (result?.success !== true) return false;
  if (testMode) return isLoopbackHostname(hostname) && result.hostname === 'example.com' && result.action === undefined;
  return result.hostname === hostname && (action === undefined || result.action === action);
}
