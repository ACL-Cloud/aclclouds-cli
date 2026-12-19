import type { ApiClient } from './api/client.js';
import type { HostingAppSummary, HostingWorker, Service } from './api/types.js';
import { CliError, ExitCode } from './errors.js';

/**
 * Bots run by the ACLClouds hosting platform: a bot migrated from a game server (listed with its server, which
 * carries `hosting_app`) or a bot created there (no server). Both are managed through
 * `/api/client/hosting/apps/{uuid}/...`; the old game server of a migrated bot is stopped for good, so it is
 * never called. Same source of truth as the panel and the MCP tools.
 */

/** Its app id on the hosting platform, or null for a game server, bot or VPS of the game nodes. */
export function hostingAppId(service: Pick<Service, 'name' | 'hosting_app'>): string | null {
    const app = service.hosting_app;
    if (!app || typeof app !== 'object') {
        return null;
    }
    if (typeof app.id === 'string' && app.id !== '' && (app.access === 'owner' || app.access === 'shared')) {
        return app.id;
    }
    throw new CliError(
        `${service.name} now runs on the ACLClouds hosting platform and this account has no access to it there.`,
        ExitCode.FORBIDDEN,
        'The owner of the bot can share it with you from the panel.',
    );
}

export function hostingPath(appId: string, suffix = ''): string {
    return `/api/client/hosting/apps/${encodeURIComponent(appId)}${suffix}`;
}

/** State of a bot on the platform in the words of a game server: running, starting or offline. */
export function hostingPowerState(state: string | undefined): string {
    if (state === 'running') {
        return 'running';
    }
    if (state === 'restarting') {
        return 'starting';
    }
    return 'offline';
}

export async function hostingWorker(client: ApiClient, appId: string): Promise<HostingWorker> {
    return (await client.get<HostingWorker>(hostingPath(appId, '/worker'))) ?? {};
}

/**
 * Bots created on the hosting platform, shaped as services (a migrated bot is already listed with its server).
 * Optional: a token limited to some services, or an account without the platform, simply has none.
 */
export async function platformBots(client: ApiClient, servers: readonly Service[]): Promise<Service[]> {
    let apps: HostingAppSummary[];
    try {
        const response = await client.get<{ apps?: unknown }>('/api/client/hosting');
        apps = Array.isArray(response?.apps) ? (response.apps as HostingAppSummary[]) : [];
    } catch {
        return [];
    }

    const linked = new Set(servers.map((server) => server.hosting_app?.id).filter((id): id is string => typeof id === 'string'));
    const bots: Service[] = [];
    for (const app of apps) {
        const id = typeof app.id === 'string' ? app.id : '';
        if (id === '' || app.type !== 'worker' || linked.has(id)) {
            continue;
        }
        bots.push({
            identifier: id,
            uuid: id,
            name: app.name || id,
            service_type: 'discord',
            // Billing status, as for a server (the live state comes from `status`).
            status: app.suspended ? 'suspended' : null,
            is_suspended: Boolean(app.suspended),
            expires_at: app.renews_at ?? null,
            plan: app.plan?.name ? { name: app.plan.name } : null,
            hosting_app: { id, name: app.name, status: app.status ?? null, access: app.shared ? 'shared' : 'owner' },
            hosting_backed: true,
        });
    }
    return bots;
}

/** `/a`, `b/c` → `/a/b/c`: the platform takes absolute paths. */
export function absolutePath(...parts: string[]): string {
    const joined = `/${parts.filter((part) => part !== '').join('/')}`.replace(/\/+/g, '/');
    return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}
