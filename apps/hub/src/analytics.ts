import posthog from 'posthog-js';

const DEFAULT_POSTHOG_TOKEN = 'phc_B7n6NWR9GwC64F7uMsMqoQmLaWSMtn2R3ZfAHrSQxzXX';
const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';

let initialized = false;

function detectEnv(): 'prod' | 'beta' | 'dev' {
  const host = window.location?.hostname || '';
  if (!host || host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local')) return 'dev';
  if (host.endsWith('.pages.dev') || host.endsWith('.workers.dev')) return 'beta';
  return 'prod';
}

export function initAnalytics(): void {
  if (initialized) return;
  const token = (import.meta.env.VITE_PUBLIC_POSTHOG_TOKEN as string | undefined) ?? DEFAULT_POSTHOG_TOKEN;
  const host = (import.meta.env.VITE_PUBLIC_POSTHOG_HOST as string | undefined) ?? DEFAULT_POSTHOG_HOST;
  if (!token) return;
  try {
    posthog.init(token, {
      api_host: host,
      defaults: '2026-08-30',
      // Keep COEP: require-corp clean by avoiding runtime cross-origin <script> injection.
      disable_external_dependency_loading: true,
    });
    posthog.register({ app: 'splat-tools', env: detectEnv() });
    initialized = true;
  } catch {
    // Analytics stays strictly optional if blocked or unavailable.
  }
}

export function trackToolMounted(route: string): void {
  if (!initialized) return;
  try {
    posthog.capture('tool_opened', { tool: route });
  } catch {
    // Never block navigation on analytics errors.
  }
}
